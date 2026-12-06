/** @fileoverview Sends the daily reminder to finish postcard drafts. */
/** Asks the mail service to deliver the reminder when the schedule runs. */
export function sendReminder() { return fetch('https://api.resend.com/emails', { method: 'POST' }); }
