/** Error whose message is written for the editor and safe to display. */
export class UserError extends Error {
  constructor(message, status = 400, details = undefined) {
    super(message);
    this.status = status;
    this.details = details;
  }
}
