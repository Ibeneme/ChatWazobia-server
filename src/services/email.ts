import nodemailer from 'nodemailer';
import { env } from '../config/env';
import { AppError } from '../utils/errors';
import { logger } from '../utils/logger';

const transporter =
  env.EMAIL_USER && env.EMAIL_PASS
    ? nodemailer.createTransport({ service: 'gmail', auth: { user: env.EMAIL_USER, pass: env.EMAIL_PASS } })
    : null;

/** Sends the waitlist confirmation. Skipped (with a warning) when email is not configured. */
export async function sendWaitlistConfirmation(toEmail: string): Promise<void> {
  if (!transporter) {
    logger.warn(`EMAIL_USER/EMAIL_PASS not set; waitlist confirmation to ${toEmail} was not sent.`);
    return;
  }
  const mailOptions = {
    from: sender(),
    to: toEmail,
    subject: "You're on the Waitlist – Chat Wazobia AI",
    html: `
      <html>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
        <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;700&display=swap" rel="stylesheet" />
        <style>
          body {
            background-color: #000;
            font-family: 'Plus Jakarta Sans', sans-serif;
            color: #ffffff;
            padding: 24px;
            background-image: url('https://i.imgur.com/v536aro.jpg');
            background-size: cover;
            background-repeat: no-repeat;
            background-position: center;
          }
          .overlay {
            background-color: #000;
            padding: 30px;
            border-radius: 8px;
            font-family: 'Plus Jakarta Sans', sans-serif;
          }
          h2, h3 {
            font-weight: 700;
            color: #ffffff;
            font-family: 'Plus Jakarta Sans', sans-serif;
          }
          h2 {
            font-size: 28px;
            margin-bottom: 20px;
          }
          h3 {
            font-size: 22px;
            margin-top: 30px;
          }
          p, li {
            font-size: 16px;
            line-height: 1.6;
            margin-bottom: 16px;
            color: #ffffff;
            font-family: 'Plus Jakarta Sans', sans-serif;
          }
          li {
            list-style-type: none;
          }
          .bold {
            font-weight: 700;
          }
          a {
            color: #05D75C;
            font-weight: bold;
            text-decoration: none;
            font-family: 'Plus Jakarta Sans', sans-serif;
          }
          footer {
            margin-top: 50px;
            font-style: italic;
            color: #ffffff;
            font-family: 'Plus Jakarta Sans', sans-serif;
          }
        </style>
      </head>
      <body>
        <div class="overlay">
          <img src="https://i.imgur.com/5q9Eoum.png" alt="Chat Wazobia AI Logo" style="max-width: 40px; margin-bottom: 30px;" />
          <h2>Welcome to <span class="bold">Chat Wazobia AI</span></h2>

          <p><span class="bold">You're officially on the waitlist!</span> We're thrilled to have you join our early community shaping the future of communication in Africa and beyond.</p>

          <p style="font-size: 18px; color: #05D75C; font-weight: bold;">Mobile App Coming Soon!</p>

          <h3>Our Features</h3>
          <ul>
            <li><span class="bold">AI Translation:</span> Communicate across 2000+ African languages in real time.</li>
            <li><span class="bold">HD Voice/Video Calls:</span> Seamless, high-quality conversations anywhere.</li>
            <li><span class="bold">AI Photo Studio:</span> Create and enhance images with powerful AI tools.</li>
            <li><span class="bold">Interactive Games:</span> Culturally-rich games like Eyo to stay entertained.</li>
            <li><span class="bold">Private Messaging:</span> End-to-end encrypted chats and calls.</li>
            <li><span class="bold">Language Learning:</span> Personalized lessons and quizzes to grow your skills.</li>
            <li><span class="bold">Offline Mode:</span> Access key features even without internet.</li>
            <li><span class="bold">Cultural Community:</span> Engage in forums and connect with others.</li>
            <li><span class="bold">Smart Notifications:</span> Stay in the loop without being overwhelmed.</li>
          </ul>

          <p>We’ll keep you updated with exclusive sneak peeks and beta access opportunities as we launch.</p>

          <p>In the meantime, visit <a  style="font-size: 18px; color: #05D75C; font-weight: bold;href="https://www.chatwazobiaai.com" target="_blank">www.chatwazobiaai.com</a> to learn more and stay connected.</p>

          <footer>– The Chat Wazobia AI Team</footer>
        </div>
      </body>
      </html>
      `,
  };

  await transporter.sendMail(mailOptions);
}

/** Who emails come from. Gmail shows this name, and the address once it is set up as a "Send mail as" alias. */
const sender = () => env.EMAIL_FROM || `"ChatWazobia AI" <${env.EMAIL_USER}>`;
const NO_REPLY = 'noreply@chatwazobiaai.com';

const LEADS: Record<'current' | 'new' | 'signup', { subject: string; lead: string }> = {
  current: { subject: 'Confirm your email change', lead: 'Someone is changing the email on your ChatWazobia account. If this is you, enter this code in the app.' },
  new: { subject: 'Confirm your email', lead: 'Enter this code in the ChatWazobia app to confirm this email for your account.' },
  signup: { subject: 'Verify your email', lead: 'Welcome to ChatWazobia. Enter this code in the app to verify your email and finish setting up your account.' },
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Sends a verification code by email. Throws when email is not set up on the server. */
export async function sendEmailCode(toEmail: string, code: string, purpose: 'current' | 'new' | 'signup'): Promise<void> {
  if (!transporter) {
    // Dev mode and tests (no mail account set up): the code comes back in the response instead.
    if (env.OTP_DEV_EXPOSE) {
      logger.info(`[email:console] ${purpose} code for ${toEmail}`);
      return;
    }
    throw new AppError(503, 'EMAIL_UNAVAILABLE', 'Email is not available right now.');
  }
  const { subject, lead } = LEADS[purpose];
  const footer = "The code expires in 10 minutes. If this wasn't you, ignore this email and never share the code.";
  try {
    await transporter.sendMail({
      from: sender(),
      replyTo: NO_REPLY,
      to: toEmail,
      subject: `${code} is your ChatWazobia code`,
      text: `${subject}\n\n${lead}\n\nYour code: ${code}\n\n${footer}\n\nChatWazobia AI · www.chatwazobiaai.com`,
      html: `<!doctype html><html><body style="margin:0;background:#f2f2f2;font-family:Helvetica,Arial,sans-serif;color:#0a0a0a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:16px;padding:32px">
<tr><td style="font-size:14px;font-weight:700;letter-spacing:.4px">ChatWazobia AI</td></tr>
<tr><td style="padding-top:24px;font-size:22px;font-weight:700">${escapeHtml(subject)}</td></tr>
<tr><td style="padding-top:12px;font-size:15px;line-height:1.6;color:#3a3a3a">${escapeHtml(lead)}</td></tr>
<tr><td style="padding-top:24px"><div style="background:#0a0a0a;color:#ffffff;border-radius:12px;padding:18px;text-align:center;font-size:32px;font-weight:700;letter-spacing:10px">${escapeHtml(code)}</div></td></tr>
<tr><td style="padding-top:20px;font-size:13px;line-height:1.6;color:#8c8c8c">${escapeHtml(footer)}</td></tr>
</table>
<p style="font-size:12px;color:#8c8c8c">ChatWazobia AI · <a href="https://www.chatwazobiaai.com" style="color:#8c8c8c">www.chatwazobiaai.com</a> · Please don't reply to this email.</p>
</td></tr></table></body></html>`,
    });
  } catch (error) {
    logger.error('Could not send an email code', error);
    throw new AppError(503, 'EMAIL_UNAVAILABLE', 'We could not send the email. Check the address and try again.');
  }
}
