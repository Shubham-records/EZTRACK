import os
import re

FRONTEND_DIR = "/home/shub/EZTRACK/frontend/src"

def process_file(filepath):
    with open(filepath, 'r', encoding='utf-8') as f:
        content = f.read()
    
    original = content
    # We remove explicit Authorization headers that use localStorage
    content = re.sub(r'["\']?Authorization["\']?\s*:\s*`Bearer \$\{?' \
                     r'localStorage\.getItem\([\'"]eztracker_jwt_access_control_token[\'"]\)\}?`\s*,?\n?', 
                     '', content)
    content = re.sub(r'["\']?Authorization["\']?\s*:\s*`Bearer \$\{jwtToken\}`\s*,?\n?', '', content)
    content = re.sub(r'["\']?Authorization["\']?\s*:\s*`Bearer \$\{token\}`\s*,?\n?', '', content)
    
    # Same for X-Database-Name
    content = re.sub(r'["\']?X-Database-Name["\']?\s*:\s*localStorage\.getItem\([^)]+\)\s*,?\n?', '', content)
    content = re.sub(r'["\']?X-Database-Name["\']?\s*:\s*gymId\s*,?\n?', '', content)
    
    # Remove manual parsing logic since tokens are now HttpOnly cookies
    
    if content != original:
        with open(filepath, 'w', encoding='utf-8') as f:
            f.write(content)
        print(f"Updated headers in: {filepath}")

for root, dirs, files in os.walk(FRONTEND_DIR):
    for file in files:
        if file.endswith('.js') or file.endswith('.jsx'):
            process_file(os.path.join(root, file))
