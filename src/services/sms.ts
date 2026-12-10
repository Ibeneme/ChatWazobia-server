import { env } from '../config/env';
import { AppError } from '../utils/errors';
import { logger } from '../utils/logger';

async function sendWithTwilio(to: string, body: string): Promise<void> {
  const credentials = Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: to, From: env.TWILIO_FROM ?? '', Body: body }),
  });
  if (!response.ok) throw new Error(`Twilio responded ${response.status}: ${await response.text()}`);
}

async function sendWithTermii(to: string, body: string): Promise<void> {
  const response = await fetch('https://api.ng.termii.com/api/sms/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: env.TERMII_API_KEY,
      to: to.replace(/^\+/, ''),
      from: env.TERMII_SENDER_ID,
      sms: body,
      type: 'plain',
      channel: 'dnd',
    }),
  });
  if (!response.ok) throw new Error(`Termii responded ${response.status}: ${await response.text()}`);
}

export async function sendSms(to: string, body: string): Promise<void> {
  try {
    if (env.SMS_PROVIDER === 'twilio') await sendWithTwilio(to, body);
    else if (env.SMS_PROVIDER === 'termii') await sendWithTermii(to, body);
    else logger.info(`[sms:console] to ${to}: ${body}`);
  } catch (error) {
    logger.error('SMS delivery failed', error);
    throw new AppError(502, 'SMS_FAILED', 'We could not send the verification code. Please try again.');
  }
}
