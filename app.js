import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import { getAuth, onAuthStateChanged, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import { getFirestore, collection, getDocs, doc, setDoc, updateDoc, deleteDoc, serverTimestamp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';
import { getStorage, ref, uploadBytes, getBytes, deleteObject } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-storage.js';
import { getDatabase, ref as rtdbRef, set, onValue } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js';

const firebaseConfig = {
  apiKey: "AIzaSyB3XxSFeewmEPB6B8qCwgeCGgNMwPYmKak",
  authDomain: "esp32-ebook-reader.firebaseapp.com",
  databaseURL: "https://esp32-ebook-reader-default-rtdb.firebaseio.com",
  projectId: "esp32-ebook-reader",
  storageBucket: "esp32-ebook-reader.firebasestorage.app",
  messagingSenderId: "623425804676",
  appId: "1:623425804676:web:019d1c61dbbf01def565d1",
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const storage = getStorage(app);
const rtdb = getDatabase(app);

const $ = (id) => document.getElementById(id);
const views = { auth: $('authView'), library: $('libraryView'), reader: $('readerView') };

let currentUser = null;
let books = [];
let activeBook = null;
let isCreatingAccount = false;
let toastTimer;
let progressTimer;
let fontSize = 17;
let unsubscribeEReader = null;

// --- ESP32 Realtime Database Sync Helpers ---
function safeKey(filename) {
  return String(filename).replace(/[.#$\[\]\/]/g, '_');
}

// 1. Save a note from the Web App (ESP32 downloads it on next sync)
async function saveNoteToFirebase(filename, content) {
  const trimmed = filename.trim();
  if (!trimmed) throw new Error('Enter a note filename first.');
  const cleanName = trimmed.endsWith('.txt') ? trimmed : `${trimmed}.txt`;
  const key = safeKey(cleanName);

  await set(rtdbRef(rtdb, `ereader/notes/${key}`), {
    filename: cleanName,
    content
  });
  return cleanName;
}

// 2. Listen live for ESP32 reading progress, books list, and notes
function subscribeToEReader(onUpdate, onError) {
  return onValue(
    rtdbRef(rtdb, 'ereader'),
    (snapshot) => {
      const data = snapshot.val() || {};
      const rawBooks = data.booksList || [];
      const booksList = (Array.isArray(rawBooks) ? rawBooks : Object.values(rawBooks)).filter(Boolean);
      onUpdate({
        booksList,
        progress: data.progress || {},
        notes: data.notes || {}
      });
    },
    (error) => {
      console.error('ESP32 Realtime Database sync error:', error);
      if (onError) onError(error);
    }
  );
}

// Builds the ESP32 Sync & Notes section inside #libraryView so no HTML edits are required
function ensureEReaderPanel() {
  if ($('esp32SyncPanel') || !views.library) return;

  const panel = document.createElement('section');
  panel.id = 'esp32SyncPanel';
  panel.className = 'mt-5 pt-4 border-top';
  panel.innerHTML = `
    <div class="d-flex justify-content-between align-items-center mb-3">
      <h2 class="h5 mb-0">ESP32 E-Reader Sync</h2>
      <span id="esp32SyncStatus" class="small text-secondary">Connecting…</span>
    </div>
    <div class="row g-4">
      <div class="col-md-5">
        <div class="mb-3">
          <h3 class="h6">Books on ESP32</h3>
          <ul id="esp32BooksList" class="list-group list-group-flush small">
            <li class="list-group-item px-0 text-secondary">Waiting for ESP32 data…</li>
          </ul>
        </div>
        <div>
          <h3 class="h6">Synced Notes</h3>
          <ul id="esp32NotesList" class="list-group list-group-flush small">
            <li class="list-group-item px-0 text-secondary">No notes yet.</li>
          </ul>
        </div>
      </div>
      <div class="col-md-7">
        <h3 class="h6">Send / Edit Note for ESP32</h3>
        <form id="esp32NoteForm" class="d-flex flex-column gap-2">
          <input id="esp32NoteFilename" type="text" class="form-control form-control-sm" placeholder="Filename (e.g. study.txt)" required />
          <textarea id="esp32NoteContent" rows="5" class="form-control form-control-sm" placeholder="Write a note to sync to your ESP32…"></textarea>
          <div class="d-flex align-items-center gap-2">
            <button id="esp32NoteSubmit" type="submit" class="btn btn-dark btn-sm">Save note to ESP32</button>
            <button id="esp32NoteClear" type="button" class="btn btn-outline-secondary btn-sm">Clear</button>
          </div>
        </form>
      </div>
    </div>
  `;

  views.library.append(panel);

  $('esp32NoteForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const submitBtn = $('esp32NoteSubmit');
    const filename = $('esp32NoteFilename').value;
    const content = $('esp32NoteContent').value;
    submitBtn.disabled = true;
    try {
      const savedName = await saveNoteToFirebase(filename, content);
      $('esp32NoteFilename').value = savedName;
      showToast(`Saved “${savedName}” for ESP32 sync.`);
    } catch (error) {
      console.error('Could not save ESP32 note:', error);
      showToast(error.message || 'Could not save note. Check Realtime Database rules.');
    } finally {
      submitBtn.disabled = false;
    }
  });

  $('esp32NoteClear').addEventListener('click', () => {
    $('esp32NoteFilename').value = '';
    $('esp32NoteContent').value = '';
  });
}

function renderEReaderData({ booksList, progress, notes }) {
  ensureEReaderPanel();
  const statusEl = $('esp32SyncStatus');
  const booksEl = $('esp32BooksList');
  const notesEl = $('esp32NotesList');
  if (!booksEl || !notesEl) return;

  if (statusEl) statusEl.textContent = 'Live';

  // Render ESP32 books & reading progress
  booksEl.innerHTML = '';
  if (booksList.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'list-group-item px-0 text-secondary';
    empty.textContent = 'No books reported by ESP32 yet.';
    booksEl.append(empty);
  } else {
    for (const bookName of booksList) {
      const li = document.createElement('li');
      li.className = 'list-group-item px-0 d-flex justify-content-between align-items-center';
      const titleSpan = document.createElement('span');
      titleSpan.textContent = bookName;
      const progSpan = document.createElement('span');
      progSpan.className = 'text-secondary';
      const value = progress[safeKey(bookName)];
      progSpan.textContent = value !== undefined ? `Progress: ${value}` : 'Not started';
      li.append(titleSpan, progSpan);
      booksEl.append(li);
    }
  }

  // Render ESP32 notes (click any note to load it into the editor)
  notesEl.innerHTML = '';
  const noteEntries = Object.values(notes).filter((item) => item && typeof item === 'object');
  if (noteEntries.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'list-group-item px-0 text-secondary';
    empty.textContent = 'No synced notes yet.';
    notesEl.append(empty);
  } else {
    for (const note of noteEntries) {
      const li = document.createElement('li');
      li.className = 'list-group-item px-0';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-link btn-sm p-0 text-decoration-none text-start';
      btn.textContent = note.filename || 'untitled.txt';
      btn.addEventListener('click', () => {
        $('esp32NoteFilename').value = note.filename || '';
        $('esp32NoteContent').value = note.content || '';
        showToast(`Loaded “${note.filename || 'note'}” for editing.`);
      });
      li.append(btn);
      notesEl.append(li);
    }
  }
}

function startEReaderSync() {
  stopEReaderSync();
  ensureEReaderPanel();
  unsubscribeEReader = subscribeToEReader(
    renderEReaderData,
    () => {
      const statusEl = $('esp32SyncStatus');
      if (statusEl) statusEl.textContent = 'Check RTDB URL / rules';
    }
  );
}

function stopEReaderSync() {
  if (unsubscribeEReader) {
    unsubscribeEReader();
    unsubscribeEReader = null;
  }
}

// --- Existing Library & Reader Logic ---

function showView(name) {
  Object.entries(views).forEach(([key, element]) => element.classList.toggle('d-none', key !== name));
  $('accountBar').classList.toggle('d-none', name === 'auth');
}

function showToast(message) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2800);
}

function friendlyAuthError(error) {
  const messages = {
    'auth/invalid-email': 'Enter a valid email address.',
    'auth/user-not-found': 'No account was found for that email.',
    'auth/wrong-password': 'That password is incorrect.',
    'auth/invalid-credential': 'Email or password is incorrect.',
    'auth/email-already-in-use': 'An account already exists for that email.',
    'auth/weak-password': 'Use a password with at least 6 characters.',
    'auth/too-many-requests': 'Too many attempts. Try again in a little while.'
  };
  return messages[error.code] || 'Could not sign in. Check your Firebase setup and try again.';
}

function niceDate(value) {
  if (!value) return 'Just added';
  const date = value.toDate ? value.toDate() : new Date(value);
  return Number.isNaN(date.getTime()) ? 'Just added' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function renderBooks() {
  const query = $('searchInput').value.trim().toLowerCase();
  const filtered = books.filter((book) => book.title.toLowerCase().includes(query));
  $('bookCount').textContent = `${books.length} ${books.length === 1 ? 'book' : 'books'}`;
  $('bookGrid').innerHTML = '';
  $('bookGrid').classList.toggle('d-none', filtered.length === 0);
  $('emptyState').classList.toggle('d-none', books.length > 0);
  if (books.length > 0 && filtered.length === 0) {
    $('bookGrid').classList.remove('d-none');
    $('bookGrid').innerHTML = '<p class="text-secondary small">No books match that search.</p>';
    return;
  }
  for (const book of filtered) {
    const progress = Math.max(0, Math.min(100, Number(book.progress) || 0));
    const card = document.createElement('article');
    card.className = 'book-card';
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', `Read ${book.title}`);
    card.innerHTML = `<span class="book-type">${book.fileType === 'md' ? 'Markdown' : 'Text file'}</span><h2 class="book-title"></h2><div class="book-author">${progress ? `${progress}% complete` : 'Ready to read'}</div><div class="card-bottom"><span>${niceDate(book.createdAt)}</span><span class="card-progress"><span style="width:${progress}%"></span></span></div><button class="delete-book" type="button" aria-label="Delete book" title="Delete book">×</button>`;
    card.querySelector('.book-title').textContent = book.title;
    card.addEventListener('click', (event) => {
      if (!event.target.closest('.delete-book')) openBook(book);
    });
    card.addEventListener('keydown', (event) => {
      if ((event.key === 'Enter' || event.key === ' ') && !event.target.closest('.delete-book')) {
        event.preventDefault();
        openBook(book);
      }
    });
    card.querySelector('.delete-book').addEventListener('click', (event) => {
      event.stopPropagation();
      removeBook(book);
    });
    $('bookGrid').append(card);
  }
}

async function loadBooks() {
  $('uploadStatus').textContent = 'Loading your shelf…';
  try {
    const snapshot = await getDocs(collection(db, 'users', currentUser.uid, 'books'));
    books = snapshot.docs.map((item) => ({ id: item.id, ...item.data() })).sort((a, b) => {
      const aTime = a.createdAt?.toMillis?.() || 0;
      const bTime = b.createdAt?.toMillis?.() || 0;
      return bTime - aTime;
    });
    renderBooks();
    $('uploadStatus').textContent = '';
  } catch (error) {
    console.error(error);
    $('uploadStatus').textContent = 'Could not load the shelf. Check Firestore is enabled and its rules are deployed.';
  }
}

function titleFromFilename(name) {
  return name.replace(/\.(txt|md)$/i, '').replace(/[_-]+/g, ' ').trim() || 'Untitled book';
}

async function uploadBook(file) {
  if (!file) return;
  const extension = file.name.split('.').pop().toLowerCase();
  if (!['txt', 'md'].includes(extension)) {
    showToast('Please choose a .txt or .md file.');
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    showToast('Books must be smaller than 10 MB.');
    return;
  }
  const title = titleFromFilename(file.name);
  const bookId = crypto.randomUUID();
  const storagePath = `users/${currentUser.uid}/books/${bookId}.${extension}`;
  $('uploadStatus').textContent = `Adding “${title}”…`;
  $('bookFile').disabled = true;
  try {
    await uploadBytes(ref(storage, storagePath), file, { contentType: 'text/plain' });
    await setDoc(doc(db, 'users', currentUser.uid, 'books', bookId), {
      bookId, title, fileName: file.name, fileType: extension, storagePath,
      size: file.size, progress: 0, createdAt: serverTimestamp()
    });
    await loadBooks();
    showToast('Book added to your shelf.');
  } catch (error) {
    console.error(error);
    $('uploadStatus').textContent = 'Upload failed. Check your Firebase Storage setup and rules.';
    showToast('Could not upload this book.');
  } finally {
    $('bookFile').disabled = false;
    $('bookFile').value = '';
  }
}

async function openBook(book) {
  try {
    showView('reader');
    $('readerBookTitle').textContent = book.title;
    $('readingTitle').textContent = book.title;
    $('readingText').textContent = 'Opening your book…';
    const bytes = await getBytes(ref(storage, book.storagePath), 10 * 1024 * 1024);
    const text = new TextDecoder('utf-8').decode(bytes);
    if (!text.trim()) throw new Error('This file is empty.');
    activeBook = { ...book, text };
    $('readingText').textContent = text;
    $('readingArea').scrollTop = 0;
    requestAnimationFrame(() => {
      const maxScroll = $('readingArea').scrollHeight - $('readingArea').clientHeight;
      $('readingArea').scrollTop = maxScroll * ((Number(book.progress) || 0) / 100);
      updateReadingProgress();
    });
  } catch (error) {
    console.error(error);
    showView('library');
    showToast(error.message === 'This file is empty.' ? error.message : 'Could not open this book. Check Storage rules.');
  }
}

function updateReadingProgress() {
  if (!activeBook) return;
  const area = $('readingArea');
  const maxScroll = area.scrollHeight - area.clientHeight;
  const percent = maxScroll <= 0 ? 100 : Math.round((area.scrollTop / maxScroll) * 100);
  $('readingProgress').textContent = `${percent}% read`;
  $('progressBar').style.width = `${percent}%`;
  const words = activeBook.text.trim().split(/\s+/).filter(Boolean).length;
  $('readingWords').textContent = `${words.toLocaleString()} words`;
  clearTimeout(progressTimer);
  progressTimer = setTimeout(async () => {
    if (!currentUser || !activeBook) return;
    try {
      await updateDoc(doc(db, 'users', currentUser.uid, 'books', activeBook.id), { progress: percent, updatedAt: serverTimestamp() });
      const stored = books.find((book) => book.id === activeBook.id);
      if (stored) stored.progress = percent;
    } catch (error) { console.error('Could not save reading progress', error); }
  }, 650);
}

async function removeBook(book) {
  if (!confirm(`Remove “${book.title}” from your shelf?`)) return;
  try {
    await deleteObject(ref(storage, book.storagePath));
    await deleteDoc(doc(db, 'users', currentUser.uid, 'books', book.id));
    books = books.filter((item) => item.id !== book.id);
    renderBooks();
    showToast('Book removed.');
  } catch (error) {
    console.error(error);
    showToast('Could not remove this book.');
  }
}

$('authForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('authError').textContent = '';
  $('authSubmit').disabled = true;
  const email = $('emailInput').value.trim();
  const password = $('passwordInput').value;
  try {
    if (isCreatingAccount) await createUserWithEmailAndPassword(auth, email, password);
    else await signInWithEmailAndPassword(auth, email, password);
  } catch (error) {
    $('authError').textContent = friendlyAuthError(error);
  } finally { $('authSubmit').disabled = false; }
});

$('toggleAuthMode').addEventListener('click', () => {
  isCreatingAccount = !isCreatingAccount;
  $('authTitle').textContent = isCreatingAccount ? 'Create your account' : 'Welcome back';
  $('authSubtitle').textContent = isCreatingAccount ? 'Start a private shelf of your own.' : 'Sign in to open your library.';
  $('authSubmit').innerHTML = isCreatingAccount ? 'Create account <span>→</span>' : 'Sign in <span>→</span>';
  $('authSwitchText').textContent = isCreatingAccount ? 'Already have an account?' : 'New to Marginalia?';
  $('toggleAuthMode').textContent = isCreatingAccount ? 'Sign in' : 'Create an account';
  $('passwordInput').autocomplete = isCreatingAccount ? 'new-password' : 'current-password';
  $('authError').textContent = '';
});

$('signOutButton').addEventListener('click', () => signOut(auth));
$('bookFile').addEventListener('change', (event) => uploadBook(event.target.files[0]));
$('searchInput').addEventListener('input', renderBooks);
$('backToShelf').addEventListener('click', () => { activeBook = null; showView('library'); renderBooks(); });
$('readingArea').addEventListener('scroll', updateReadingProgress, { passive: true });
$('fontDown').addEventListener('click', () => { fontSize = Math.max(13, fontSize - 1); $('readingText').style.fontSize = `${fontSize}px`; });
$('fontUp').addEventListener('click', () => { fontSize = Math.min(26, fontSize + 1); $('readingText').style.fontSize = `${fontSize}px`; });

onAuthStateChanged(auth, async (user) => {
  currentUser = user;
  if (user) {
    $('accountEmail').textContent = user.email || 'Reader';
    showView('library');
    startEReaderSync();
    await loadBooks();
  } else {
    stopEReaderSync();
    books = [];
    activeBook = null;
    showView('auth');
  }
});
