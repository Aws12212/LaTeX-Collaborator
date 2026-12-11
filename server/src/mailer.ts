// Sending email: address confirmations and password resets.
//
// With RESEND_API_KEY set, mail goes out through Resend (resend.com), an email
// API with a free tier. Without it, each email is printed to the server's log
// instead, which is enough to develop and demo: run `fly logs` to see them on
// the live server.
export interface Email {
  to: string
  subject: string
  text: string
}

export interface Mailer {
  send(email: Email): Promise<void>
}

/** Prints emails to the log instead of sending them. */
export class LogMailer implements Mailer {
  async send(email: Email): Promise<void> {
    console.log(`[mail] (not sent: no RESEND_API_KEY) to ${email.to}: ${email.subject}\n${email.text}\n`)
  }
}

export class ResendMailer implements Mailer {
  private readonly apiKey: string
  private readonly from: string

  constructor(apiKey: string, from: string) {
    this.apiKey = apiKey
    this.from = from
  }

  async send(email: Email): Promise<void> {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: [email.to], subject: email.subject, text: email.text }),
    })
    if (!response.ok) {
      throw new Error(`Resend refused the email (${response.status}): ${await response.text()}`)
    }
  }
}

/** Collects emails instead of sending them; for tests. */
export class MemoryMailer implements Mailer {
  readonly sent: Email[] = []

  async send(email: Email): Promise<void> {
    this.sent.push(email)
  }
}

export function mailerFromEnvironment(): Mailer {
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) return new LogMailer()
  return new ResendMailer(apiKey, process.env.MAIL_FROM ?? 'collab-tex <onboarding@resend.dev>')
}
