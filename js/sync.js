// 클라우드 백업 (수동 동기화). 버튼을 눌렀을 때만 이 모듈과 Firebase SDK를 불러옴 → 평소엔 완전 오프라인.
//
// 저장 위치: Firestore users/{uid}/decks/{deckId}
//   { title, updatedAt, progress: { [cardId]: { r: rating, l: last, c: count, d: due } } }
// 보안 규칙(firestore.rules)으로 본인 계정 칸만 읽고 쓸 수 있음.
// 덱 파일(문제 내용)은 올리지 않고 평가 기록만 올림.
//
// 합치기 규칙: 문제별로 last(마지막 평가 시각)가 더 최근인 기록이 이김.
// 오답노트에서 빼기·진행 초기화는 rating 0 기록(시각 포함)으로 남겨서, 동기화 때 옛 기록이 되살아나지 않게 함.

const SDK = 'https://www.gstatic.com/firebasejs/10.12.2';
const CONFIG = {
  apiKey: 'AIzaSyASNL0E02v06mH_o57zj380l_0Y4GOp7Aw',
  authDomain: 'flashdeck-76be10.firebaseapp.com',
  projectId: 'flashdeck-76be10',
  storageBucket: 'flashdeck-76be10.firebasestorage.app',
  messagingSenderId: '900600599282',
  appId: '1:900600599282:web:eb27dfe66936659264b66b',
};

let fb = null;

async function load() {
  if (fb) return fb;
  const [appM, authM, fsM] = await Promise.all([
    import(`${SDK}/firebase-app.js`),
    import(`${SDK}/firebase-auth.js`),
    import(`${SDK}/firebase-firestore.js`),
  ]);
  const app = appM.initializeApp(CONFIG);
  const auth = authM.getAuth(app);
  const fs = fsM.getFirestore(app);
  // 저장된 로그인 상태가 복원될 때까지 기다림
  await new Promise((res) => { const off = authM.onAuthStateChanged(auth, () => { off(); res(); }); });
  fb = { authM, fsM, auth, fs };
  return fb;
}

const userInfo = (u) => (u ? { uid: u.uid, email: u.email || '' } : null);

export async function currentUser() {
  const { auth } = await load();
  return userInfo(auth.currentUser);
}

// 팝업 로그인 (홈 화면 앱에서 팝업이 막히면 리디렉트로 재시도)
export async function signIn() {
  const { authM, auth } = await load();
  const provider = new authM.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    const r = await authM.signInWithPopup(auth, provider);
    return userInfo(r.user);
  } catch (e) {
    if (e?.code === 'auth/popup-blocked' || e?.code === 'auth/operation-not-supported-in-this-environment') {
      await authM.signInWithRedirect(auth, provider);
      return null;
    }
    throw e;
  }
}

// 리디렉트 로그인으로 돌아왔을 때 결과 받기
export async function redirectResult() {
  const { authM, auth } = await load();
  const r = await authM.getRedirectResult(auth).catch(() => null);
  return userInfo(r?.user || auth.currentUser);
}

export async function signOutCloud() {
  const { authM, auth } = await load();
  await authM.signOut(auth);
}

const pack = (p) => ({ r: p.rating || 0, l: p.last || 0, c: p.count || 0, d: p.due || 0 });
const unpack = (deckId, cardId, v) => ({ key: `${deckId}|${cardId}`, deckId, cardId, rating: v.r || 0, last: v.l || 0, count: v.c || 0, due: v.d || 0 });

/**
 * 합치기 동기화.
 * decks: [{id, title}], progressOf(deckId) → 그 덱의 로컬 기록 배열
 * 반환: { changedLocal: 기기에 저장할 기록 배열, pulled, pushed, cloudOnly: [제목] }
 */
export async function syncAll(decks, progressOf) {
  const { fsM, fs, auth } = await load();
  const u = auth.currentUser;
  if (!u) throw new Error('로그인이 필요해요');
  const changedLocal = [];
  let pulled = 0;
  let pushed = 0;

  for (const d of decks) {
    const ref = fsM.doc(fs, 'users', u.uid, 'decks', d.id);
    const snap = await fsM.getDoc(ref);
    const cloud = (snap.exists() && snap.data().progress) || {};
    const local = new Map(progressOf(d.id).map((p) => [p.cardId, p]));
    const merged = {};
    const ids = new Set([...Object.keys(cloud), ...local.keys()]);
    let cloudChanged = false;
    for (const cardId of ids) {
      const lp = local.get(cardId);
      const cv = cloud[cardId];
      if (cv && (!lp || (cv.l || 0) > (lp.last || 0))) {
        merged[cardId] = cv; // 클라우드가 더 최근 → 기기로
        changedLocal.push(unpack(d.id, cardId, cv));
        pulled++;
      } else {
        merged[cardId] = pack(lp);
        if (!cv || (lp.last || 0) > (cv.l || 0)) { cloudChanged = true; pushed++; }
      }
    }
    if (cloudChanged || !snap.exists()) {
      await fsM.setDoc(ref, { title: d.title, updatedAt: Date.now(), progress: merged });
    }
  }

  // 이 기기에는 없는 덱 (덱 파일을 가져오면 다음 동기화 때 기록이 합쳐짐)
  const all = await fsM.getDocs(fsM.collection(fs, 'users', u.uid, 'decks'));
  const localIds = new Set(decks.map((d) => d.id));
  const cloudOnly = all.docs.filter((x) => !localIds.has(x.id)).map((x) => x.data().title || x.id);

  return { changedLocal, pulled, pushed, cloudOnly };
}
