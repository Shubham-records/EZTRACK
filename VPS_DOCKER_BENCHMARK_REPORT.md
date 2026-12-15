# EZTRACK VPS Docker & Backend Benchmark Report

**Server Tested**: `72.61.237.116` (`hcs_web`)  
**Architecture**: AMD EPYC 7543P 32-Core Processor (1 vCPU assigned)  
**Total Memory**: 3,916 MiB (~3.8 GiB)  
**Disk**: 48 GB NVMe SSD (Ubuntu 24.04.3 LTS Noble)  
**Target Process**: EZTRACK FastAPI Backend (Python 3.12, Uvicorn 2 workers) in Docker  
**Existing Services**: PM2 process `hypecia` (PID 93588, Next.js on port 3000, 35 days uptime)  

---

## 1. Executive Verdict: Should You Buy the Same VPS?

> [!IMPORTANT]
> **Verdict: YES, this VPS specification (1 vCPU, 4 GB RAM) is more than sufficient.**  
> It comfortably runs both your existing PM2 application and your containerized FastAPI backend simultaneously, with **~2.8 GB of RAM still available** for database caching, spikes, or future microservices.

### Summary of Measured Consumption:
- **FastAPI Docker Container RAM**: **~206.6 MiB** steady-state (out of 512 MB capped limit).
- **Docker Daemon Overhead**: **~56 MiB** host RAM.
- **Total RAM Footprint (Container + Docker)**: **~263 MiB** (~6.7% of total system RAM).
- **Host Available Memory Remaining**: **2,803 MiB (71.5% of total system RAM free/available)**.
- **CPU Usage**: Spikes to ~95% for 3 seconds during initial process spawning and layer compilation, then stabilizes to **0.55% – 2.98%** under active traffic.
- **Disk Usage**: **1.8 GB** (includes Docker runtime, Python 3.12-slim base image, C build tools `gcc`/`libpq-dev`, and all Python packages).
- **Impact on Existing PM2 Services**: **ZERO impact**. Process `hypecia` remained online with 0 restarts, 0 downtime, and exactly 335.4 MB RAM.

---

## 2. Resource Consumption Benchmark Matrix

| State / Metric | Host RAM Used | Host RAM Available | Container RAM | Container CPU % | PM2 `hypecia` Status | Disk Used |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Baseline (PM2 Only)** | 849 MiB (21.7%) | 3,066 MiB | *N/A* | *N/A* | Online (335.4 MB, 0 restarts) | 7.8 GB (17%) |
| **Docker Daemon Installed** | 905 MiB (23.1%) | 3,010 MiB | *N/A* | 0.0% | Online (335.4 MB, 0 restarts) | 8.6 GB (18%) |
| **Backend Running (Idle)** | 1,112 MiB (28.4%) | 2,803 MiB | **206.6 MiB** | **2.98%** | Online (335.4 MB, 0 restarts) | 9.6 GB (21%) |
| **Under Load (100 Requests)** | 1,112 MiB (28.4%) | 2,803 MiB | **206.8 MiB** | **0.55%** | Online (335.4 MB, 0 restarts) | 9.6 GB (21%) |

### Traffic & Rate Limiting Test (100 Requests to `/docs`):
- **HTTP 200 OK**: 59 requests served successfully.
- **HTTP 429 Too Many Requests**: 41 requests intercepted by SlowAPI rate limiter (proving rate-limiting security works as designed without crashing the container).
- **Container Health**: `Up (healthy)`.

---

## 3. Step-by-Step Deployment Record

All files and processes were deployed into a dedicated, isolated sandbox directory (`/home/hcs_web/eztrack_benchmark`) to protect your client's existing applications.

### Step 1: Pre-requisite Inspection
Before running any installation, existing open ports and PM2 status were inspected:
```bash
pm2 list
ss -tulpn | grep LISTEN
```
*Identified: PM2 on port `3000`, Nginx on ports `80` and `443`. Port `8008` was selected to ensure zero conflict.*

### Step 2: Docker & Docker Compose v2 Installation
On Ubuntu 24.04 LTS:
```bash
sudo apt-get update -y
sudo apt-get install -y docker.io docker-compose-v2
sudo systemctl enable --now docker
sudo usermod -aG docker hcs_web
```

### Step 3: Isolated Directory & Code Deployment
A dedicated directory was created:
```bash
mkdir -p /home/hcs_web/eztrack_benchmark
cd /home/hcs_web/eztrack_benchmark
```
The backend code was transferred via SFTP and extracted into `/home/hcs_web/eztrack_benchmark/`.

### Step 4: Updated Docker Compose (`docker-compose.yml`)
The Docker configuration was updated to modern Docker Compose v2 syntax with resource limits and health checks:

```yaml
services:
  backend:
    build:
      context: .
      dockerfile: Dockerfile
    container_name: eztrack-backend
    restart: unless-stopped
    ports:
      - "${BACKEND_PORT:-8008}:8000"
    env_file:
      - .env
    environment:
      - PORT=8000
      - VERCEL_ENV=production
    healthcheck:
      test: ["CMD-SHELL", "python -c \"import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/docs')\" || exit 1"]
      interval: 15s
      timeout: 5s
      retries: 3
      start_period: 15s
    deploy:
      resources:
        limits:
          cpus: '1.0'
          memory: 512M
        reservations:
          cpus: '0.25'
          memory: 128M
```

### Step 5: Dependency Fix (`greenlet`)
During initial container startup, SQLAlchemy's async engine reported:
`ImportError: The SQLAlchemy asyncio module requires that the Python 'greenlet' library is installed.`
We updated `requirements.txt` to explicitly include `greenlet`, allowing async database sessions to initialize cleanly.

### Step 6: Container Launch & Verification
```bash
cd /home/hcs_web/eztrack_benchmark
docker compose up -d --build
```
Verification commands:
```bash
docker ps
curl -i http://127.0.0.1:8008/docs
docker stats --no-stream
```

---

## 4. Teardown & Removal Instructions (When Ready to Delete)

Whenever you are ready to remove the benchmark process and return the VPS to its exact original state, follow these simple steps:

### Option A: Remove Only the Backend Container & Test Files (Keep Docker)
If you want to keep Docker on the VPS for future projects, run:
```bash
# 1. Stop and remove container, network, and images
cd /home/hcs_web/eztrack_benchmark
sudo docker compose down --rmi all -v

# 2. Delete the benchmark folder
cd /home/hcs_web
rm -rf /home/hcs_web/eztrack_benchmark

# 3. Clean up any leftover Docker build cache
sudo docker system prune -af --volumes
```

### Option B: Complete Teardown (Remove Docker and All Files)
If you want to completely uninstall Docker and revert the VPS to the exact state before this test:
```bash
# 1. Stop and delete the container
cd /home/hcs_web/eztrack_benchmark
sudo docker compose down --rmi all -v

# 2. Delete the test folder
cd /home/hcs_web
rm -rf /home/hcs_web/eztrack_benchmark

# 3. Purge Docker packages and dependencies
sudo apt-get purge -y docker.io docker-compose-v2 containerd runc
sudo apt-get autoremove -y --purge

# 4. Remove Docker data directories
sudo rm -rf /var/lib/docker /var/lib/containerd /etc/docker
```

### Safety Guarantee:
Neither Option A nor Option B touches `/home/hcs_web/apps`, `/home/hcs_web/.pm2`, or the running `hypecia` service.
You can verify PM2 at any time with:
```bash
pm2 status
```
