---
"@kloks/backend": patch
---

Google Drive credential resolution now fails explicitly with structured codes instead of presenting unusable connections. Incomplete canonical connections (provider account without an active credential envelope) are excluded from listings; a single undecryptable envelope no longer breaks the whole connection listing; resolution throws `GOOGLE_DRIVE_CREDENTIALS_MISSING` / `GOOGLE_DRIVE_CREDENTIALS_INVALID` / `GOOGLE_DRIVE_CONNECTION_NOT_FOUND` / `GOOGLE_DRIVE_RECONNECT_REQUIRED` / `GOOGLE_DRIVE_HTTP_*` (with a sanitized Google `reason`) / `GOOGLE_DRIVE_IDENTITY_MISMATCH` so downstream UIs can distinguish reconnect-required from other failures.
