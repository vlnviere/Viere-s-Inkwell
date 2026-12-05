# Viere's Inkwell — ESP32 Ebook Reader companion

A small, responsive web library for plain text ebooks. Readers sign in with Firebase Authentication, upload `.txt` or `.md` books to private Cloud Storage, and save their reading progress in Cloud Firestore. The text layout is designed to work on both desktop and mobile screens alongside a simple ESP32 reader.

## Features

- Email/password registration and sign-in
- Per-user cloud library and private file storage
- Resume reading position saved to Firestore
- Search and remove books; adjustable reading text size
- Responsive layout built with Bootstrap 5
- Firestore and Storage rules included

## Firebase setup

1. Create a Firebase project in the [Firebase Console](https://console.firebase.google.com/).
2. Add a Web App and copy its Firebase configuration into `firebaseConfig` in `app.js`. The config object is public client configuration; access control is enforced by Firebase Rules.
3. In **Authentication → Sign-in method**, enable **Email/Password**.
4. Create a **Cloud Firestore** database and a **Cloud Storage** bucket.
5. Publish the rules from `firestore.rules` in Firestore **Rules**, and `storage.rules` in Storage **Rules**.
6. Serve the folder over HTTP(S). For local development, from this directory run `python -m http.server 8000`, then open `http://localhost:8000`. Add `localhost` to Firebase Authentication's authorized domains if needed.

The app accepts UTF-8 `.txt` and `.md` files up to 10 MB. It treats Markdown as readable plain text and does not render Markdown formatting or EPUB files.

## ESP32 integration note

The current app is the companion library/reader. An ESP32 can use Firebase Authentication to sign in and read only the signed-in user's files under `users/{uid}/books/`; book metadata lives in `users/{uid}/books/{documentId}` in Firestore. To access Firebase securely, the ESP32 should use a supported Firebase client flow and user credentials or a trusted backend; never embed Firebase Admin credentials or service account keys in the device or browser.
