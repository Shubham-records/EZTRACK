import smtplib
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart

from core.config import settings

SMTP_SERVER = "smtp.gmail.com"
SMTP_PORT = 465

def send_otp_email(to_email: str, otp: str):
    if not settings.SMTP_USERNAME or not settings.SMTP_PASSWORD:
        import logging
        logging.getLogger(__name__).warning(
            "SMTP credentials not configured — OTP email to %s was NOT sent. "
            "Set SMTP_USERNAME and SMTP_PASSWORD environment variables.",
            to_email,
        )
        return True

    msg = MIMEMultipart()
    msg['From'] = settings.SMTP_USERNAME
    msg['To'] = to_email
    msg['Subject'] = "Your EZTRACK Verification Code"

    body = f"""
    <html>
      <body>
        <h2>EZTRACK Security</h2>
        <p>Your one-time password (OTP) is: <strong>{otp}</strong></p>
        <p>This code will expire in 10 minutes. Please do not share this code with anyone.</p>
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
        print(f"Failed to send email: {e}")
        return False
