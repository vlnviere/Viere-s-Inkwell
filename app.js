import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import { getAuth, onAuthStateChanged, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import { getFirestore, collection, getDocs, doc, setDoc, updateDoc, deleteDoc, serverTimestamp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';
import { getDatabase, ref as rtdbRef, set, onValue, remove } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js';
import { firebaseConfig } from './firebase-config.js';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const rtdb = getDatabase(app);

// Keep safely under Firestore's 1 MiB (1,048,576 bytes) document limit
const MAX_BOOK_BYTES = 850 * 1024;
// Max single book size downloaded per request by ESP32-WROOM-32
const MAX_ESP32_BOOK_BYTES = 16 * 1024;
const textEncoder = new TextEncoder();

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
  return String(filename).trim().replace(/[.#$\[\]\/ %?&+:\\]/g, '_');
}

function normalizeTextForEsp32(text) {
  return String(text)
    .replace(/[\u2018\u2019\u201A]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/[\u2013\u2014\u2015]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ');
}

function esp32BookFilename(fileName) {
  const base = String(fileName || 'book').replace(/\.(txt|md)$/i, '').trim() || 'book';
  return `${base}.txt`;
}

// 1. Save / Delete Notes in Realtime Database
async function saveNoteToFirebase(filename, content) {
  const trimmed = filename.trim();
  if (!trimmed) throw new Error('Enter a note filename first.');
  const cleanName = trimmed.endsWith('.txt') ? trimmed : `${trimmed}.txt`;
  const key = safeKey(cleanName);

  await set(rtdbRef(rtdb, `ereader/notes/${key}`), {
    filename: cleanName,
    content: normalizeTextForEsp32(content)
  });
  return cleanName;
}

async function deleteNoteFromFirebase(filename) {
  const cleanName = filename.endsWith('.txt') ? filename : `${filename}.txt`;
  await remove(rtdbRef(rtdb, `ereader/notes/${safeKey(cleanName)}`));
  return cleanName;
}

// 2. Save / Delete Books in Realtime Database (content + lightweight index for ESP32)
async function syncBookToFirebase(fileName, content) {
  const cleanName = esp32BookFilename(fileName);
  const cleanContent = normalizeTextForEsp32(content);
  const byteSize = textEncoder.encode(cleanContent).length;
  if (byteSize > MAX_ESP32_BOOK_BYTES) return false;

  const key = safeKey(cleanName);
  await set(rtdbRef(rtdb, `ereader/books/${key}`), {
    filename: cleanName,
    content: cleanContent
  });
  await set(rtdbRef(rtdb, `ereader/bookIndex/${key}`), {
    filename: cleanName,
    size: byteSize
  });
  return true;
}

async function deleteBookFromFirebase(fileName) {
  const cleanName = esp32BookFilename(fileName);
  const key = safeKey(cleanName);
  await remove(rtdbRef(rtdb, `ereader/books/${key}`));
  await remove(rtdbRef(rtdb, `ereader/bookIndex/${key}`));
}

const importingEsp32Books = new Set();

async function importEsp32BooksToShelf(rtdbBooks) {
  if (!currentUser || !rtdbBooks || typeof rtdbBooks !== 'object') return;

  let addedAny = false;
  for (const item of Object.values(rtdbBooks)) {
    if (!item || typeof item !== 'object' || !item.filename || !item.content) continue;

    const cleanName = esp32BookFilename(item.filename);
    const key = safeKey(cleanName);
    if (importingEsp32Books.has(key)) continue;

    const alreadyOnShelf = books.some(
      (b) => esp32BookFilename(b.fileName || b.title).toLowerCase() === cleanName.toLowerCase()
    );
    if (alreadyOnShelf) continue;

    importingEsp32Books.add(key);
    try {
      const bookId = crypto.randomUUID();
      const title = titleFromFilename(cleanName);
      const byteSize = textEncoder.encode(item.content).length;
      const newBook = {
        bookId,
        title,
        fileName: cleanName,
        fileType: 'txt',
        content: item.content,
        size: byteSize,
        progress: 0,
        createdAt: new Date()
      };

      // Add to local array first so duplicate snapshots don't re-trigger import
      books.unshift({ id: bookId, ...newBook });
      addedAny = true;

      await setDoc(doc(db, 'users', currentUser.uid, 'books', bookId), {
        ...newBook,
        createdAt: serverTimestamp()
      });

      // Ensure bookIndex also exists for this ESP32-uploaded book
      await set(rtdbRef(rtdb, `ereader/bookIndex/${key}`), {
        filename: cleanName,
        size: byteSize
      });

      showToast(`Imported “${title}” from ESP32.`);
    } catch (err) {
      books = books.filter((b) => esp32BookFilename(b.fileName || b.title).toLowerCase() !== cleanName.toLowerCase());
      console.error('Could not import ESP32 book to shelf:', err);
      showToast('Failed to save ESP32 book to Firestore.');
    } finally {
      importingEsp32Books.delete(key);
    }
  }

  if (addedAny) renderBooks();
}

// 3. Listen live for ESP32 reading progress, books list, and notes
function subscribeToEReader(onUpdate, onError) {
  return onValue(
    rtdbRef(rtdb, 'ereader'),
    (snapshot) => {
      const data = snapshot.val() || {};
      const rawBooks = data.booksList || [];
      const booksList = (Array.isArray(rawBooks) ? rawBooks : Object.values(rawBooks)).filter(Boolean);
      const rtdbBooks = data.books || {};

      importEsp32BooksToShelf(rtdbBooks);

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

function renderEReaderData({ booksList, progress, notes }) {
  const statusEl = $('esp32SyncStatus');
  const booksEl = $('esp32BooksList');
  const notesEl = $('esp32NotesList');
  if (!booksEl || !notesEl) return;

  if (statusEl) statusEl.textContent = 'Live';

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
      progSpan.textContent = value !== undefined ? `Offset: ${value} B` : 'Not started';
      li.append(titleSpan, progSpan);
      booksEl.append(li);
    }
  }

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

// --- Library & Reader Logic (Firestore-only, Spark Plan) ---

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

async function loadBooks(mirrorToRtdb = false) {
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

    if (mirrorToRtdb) {
      for (const book of books) {
        if (book.content) {
          await syncBookToFirebase(book.fileName || book.title, book.content);
        }
      }
    }
  } catch (error) {
    console.error(error);
    $('uploadStatus').textContent = 'Could not load the shelf. Check Firestore/RTDB rules.';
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

  const title = titleFromFilename(file.name);
  $('uploadStatus').textContent = `Adding “${title}”…`;
  $('bookFile').disabled = true;

  try {
    const content = await file.text();
    if (!content.trim()) {
      showToast('This file is empty.');
      $('uploadStatus').textContent = '';
      return;
    }

    const byteSize = textEncoder.encode(content).length;
    if (byteSize > MAX_BOOK_BYTES) {
      showToast('Books must be smaller than 850 KB on the free plan.');
      $('uploadStatus').textContent = '';
      return;
    }

    const bookId = crypto.randomUUID();
    await setDoc(doc(db, 'users', currentUser.uid, 'books', bookId), {
      bookId,
      title,
      fileName: file.name,
      fileType: extension,
      content,
      size: byteSize,
      progress: 0,
      createdAt: serverTimestamp()
    });

    // Load Firestore shelf FIRST so books[] already contains this book before RTDB fires
    await loadBooks(false);

    const syncedToEsp32 = await syncBookToFirebase(file.name, content);
    if (syncedToEsp32) {
      showToast('Book added and ready for ESP32 sync.');
    } else {
      showToast('Book added to web shelf (>45 KB, skipped for ESP32).');
    }
  } catch (error) {
    console.error(error);
    $('uploadStatus').textContent = 'Upload failed. Check your Firebase rules.';
    showToast('Could not upload this book.');
  } finally {
    $('bookFile').disabled = false;
    $('bookFile').value = '';
  }
}

function openBook(book) {
  const text = book.content || '';
  if (!text.trim()) {
    showToast('This book has no saved text content.');
    return;
  }

  showView('reader');
  $('readerBookTitle').textContent = book.title;
  $('readingTitle').textContent = book.title;
  activeBook = { ...book, text };
  $('readingText').textContent = text;
  $('readingArea').scrollTop = 0;

  requestAnimationFrame(() => {
    const maxScroll = $('readingArea').scrollHeight - $('readingArea').clientHeight;
    $('readingArea').scrollTop = maxScroll * ((Number(book.progress) || 0) / 100);
    updateReadingProgress();
  });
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
    books = books.filter((item) => item.id !== book.id);
    renderBooks();
    await deleteDoc(doc(db, 'users', currentUser.uid, 'books', book.id));
    await deleteBookFromFirebase(book.fileName || book.title);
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
  $('authSwitchText').textContent = isCreatingAccount ? 'Already have an account?' : 'New to the Inkwell?';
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
    await loadBooks(true);
    startEReaderSync();
  } else {
    stopEReaderSync();
    books = [];
    activeBook = null;
    showView('auth');
  }
});

$('esp32NoteForm')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const submitBtn = $('esp32NoteSubmit');
  submitBtn.disabled = true;
  try {
    const savedName = await saveNoteToFirebase(
      $('esp32NoteFilename').value,
      $('esp32NoteContent').value
    );
    $('esp32NoteFilename').value = savedName;
    showToast(`Saved “${savedName}” for ESP32 sync.`);
  } catch (error) {
    console.error('Could not save ESP32 note:', error);
    showToast(error.message || 'Could not save note. Check Realtime Database rules.');
  } finally {
    submitBtn.disabled = false;
  }
});

$('esp32NoteDelete')?.addEventListener('click', async () => {
  const filename = $('esp32NoteFilename').value.trim();
  if (!filename) return showToast('Select a note to delete first.');
  if (!confirm(`Delete “${filename}” from ESP32?`)) return;
  try {
    const deleted = await deleteNoteFromFirebase(filename);
    $('esp32NoteFilename').value = '';
    $('esp32NoteContent').value = '';
    showToast(`Deleted “${deleted}”.`);
  } catch (error) {
    console.error('Could not delete ESP32 note:', error);
    showToast('Could not delete note.');
  }
});

$('esp32NoteClear')?.addEventListener('click', () => {
  $('esp32NoteFilename').value = '';
  $('esp32NoteContent').value = '';
});
