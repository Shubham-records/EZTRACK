import sys
import os
from pathlib import Path

# Add backend directory to sys.path
backend_dir = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(backend_dir))

# Load .env file
from dotenv import load_dotenv
load_dotenv(backend_dir / ".env")

from httpx import AsyncClient, ASGITransport
from core.csrf import generate_csrf_token
from main import app
from core.database import get_async_db
from models import Gym
from sqlalchemy.future import select

import asyncio
from core.database import AsyncSessionLocal

async def run_tests():
    async with AsyncSessionLocal() as db:
        # Check if there is any Gym in the DB
        res = await db.execute(select(Gym).limit(1))
        gym = res.scalars().first()
        if not gym:
            print("No Gym found in database! Creating a test gym.")
            import uuid
            gym = Gym(
                id=str(uuid.uuid4()),
                gymname="Test Gym",
                email="testgym@example.com",
                username="testgym",
                password_hash="dummy",
                isDeleted=False
            )
            db.add(gym)
            await db.commit()
            await db.refresh(gym)
        
        gym_id = str(gym.id)
        gym_username = gym.username
        print(f"Using Gym: {gym_username} (ID: {gym_id})")

    # We will override the authentication dependency get_current_gym to return this gym
    from core.dependencies import get_current_gym, get_jwt_payload, get_caller_role
    
    async def override_get_current_gym():
        async with AsyncSessionLocal() as db:
            res = await db.execute(select(Gym).where(Gym.id == gym_id))
            return res.scalars().first()
            
    async def override_get_caller_role():
        return ("OWNER", gym_username, None)

    async def override_get_jwt_payload():
        return {"sub": gym_id, "gymId": gym_id, "role": "OWNER"}

    app.dependency_overrides[get_current_gym] = override_get_current_gym
    app.dependency_overrides[get_caller_role] = override_get_caller_role
    app.dependency_overrides[get_jwt_payload] = override_get_jwt_payload

    endpoints = [
        "/api/auth/me",
        "/api/members/?page=1&page_size=30",
        "/api/proteins/?page=1&page_size=30",
        "/api/dashboard/stats",
        "/api/dashboard/alerts",
        "/api/dashboard/recent-activity",
        "/api/invoices/?page=1&page_size=30",
        "/api/expenses/?page=1&page_size=30",
        "/api/settings",
    ]

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # Set up CSRF cookies
        access_token = "test_access_token"
        csrf_token = generate_csrf_token(access_token)
        client.cookies.set("access_token", access_token)
        client.cookies.set("csrf_token", csrf_token)

        for url in endpoints:
            print(f"\nRequesting GET {url}...")
            try:
                response = await client.get(url)
                print(f"Status Code: {response.status_code}")
                if response.status_code != 200:
                    print(f"ERROR Response Body: {response.text}")
                else:
                    body = response.json()
                    print(f"Success! Response contains keys: {list(body.keys()) if isinstance(body, dict) else len(body)}")
            except Exception as e:
                print(f"EXCEPTION: {e}")

        print("\nRequesting PUT /api/settings...")
        try:
            response = await client.put(
                "/api/settings",
                json={"currency": "USD"},
                headers={"X-CSRF-Token": csrf_token}
            )
            print(f"Status Code: {response.status_code}")
            if response.status_code != 200:
                print(f"ERROR Response Body: {response.text}")
            else:
                body = response.json()
                print(f"Success! Response contains keys and updated currency: {body.get('currency')}")
        except Exception as e:
            print(f"EXCEPTION: {e}")

if __name__ == "__main__":
    asyncio.run(run_tests())
