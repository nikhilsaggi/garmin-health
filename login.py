"""Log in to Garmin Connect once and store a token in ~/.garminconnect.

Run in a real terminal: it prompts for email, password and an MFA code.
The password is not echoed or saved. If Garmin answers 429, wait; retrying
extends the block.
"""

import sys
from getpass import getpass

from garminconnect import Garmin

TOKENSTORE = "~/.garminconnect"


def main() -> int:
    client = Garmin(
        input("Garmin email: ").strip(),
        getpass("Garmin password (hidden): "),
        prompt_mfa=lambda: input("MFA code: ").strip(),
    )
    try:
        client.login(TOKENSTORE)
    except Exception as exc:
        print(f"Login failed: {exc}", file=sys.stderr)
        return 1
    print("Logged in. Token saved in ~/.garminconnect")
    return 0


if __name__ == "__main__":
    sys.exit(main())
