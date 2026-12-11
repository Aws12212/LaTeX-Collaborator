// Why the server closed a document's WebSocket, shared by server and browser.
// WebSocket close codes from 4000 to 4999 are free for applications to use;
// these echo the HTTP statuses 403 (Forbidden) and 423 (Locked).

/** An owner removed you from the document. */
export const REMOVED_CLOSE_CODE = 4403
/** The document is locked and you are not a member. */
export const LOCKED_CLOSE_CODE = 4423
