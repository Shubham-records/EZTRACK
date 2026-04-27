import asyncio
import logging
import smtplib
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart

from core.config import settings

logger = logging.getLogger(__name__)

SMTP_SERVER = "smtp.gmail.com"
SMTP_PORT = 465

# Shared constant used by both the email template and OTPStore.expiresAt
OTP_EXPIRY_MINUTES = 2


def _send_otp_email_sync(to_email: str, otp: str) -> bool:
    msg = MIMEMultipart()
    msg['From'] = settings.SMTP_USERNAME
    msg['To'] = to_email
    msg['Subject'] = "Your EZTRACK Verification Code"

    body = f"""
    <html>
      <body>
        <h2>EZTRACK Security</h2>
        <p>Your one-time password (OTP) is: <strong>{otp}</strong></p>
        <p>This code will expire in {OTP_EXPIRY_MINUTES} minutes. Please do not share this code with anyone.</p>
      </body>
    </html>
    """
    msg.attach(MIMEText(body, 'html'))

    try:
        server = smtplib.SMTP_SSL(SMTP_SERVER, SMTP_PORT)
        server.login(settings.SMTP_USERNAME, settings.SMTP_PASSWORD)
        server.sendmail(settings.SMTP_USERNAME, to_email, msg.as_string())
        server.quit()
        return True
    except Exception as e:
        logger.error("Failed to send OTP email to %s: %s", to_email, e)
        return False


async def send_otp_email(to_email: str, otp: str) -> bool:
    if not settings.SMTP_USERNAME or not settings.SMTP_PASSWORD:
        import logging
        logging.getLogger(__name__).warning(
            "SMTP credentials not configured — OTP email to %s was NOT sent. "
            "Set SMTP_USERNAME and SMTP_PASSWORD environment variables.",
            to_email,
        )
        return True

    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(None, _send_otp_email_sync, to_email, otp)
