// The app's own error type: a status and a message. Nothing in the name says "auth".
export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
