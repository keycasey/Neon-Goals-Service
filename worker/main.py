import subprocess
import sys
import os
import logging
import asyncio
import time
import shutil
import ast
import hmac
import aiohttp
import requests
import json
from pathlib import Path
from typing import Optional, Dict, Any
from contextlib import asynccontextmanager
from fastapi import FastAPI, BackgroundTasks, Request, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)

# Backend API URL (worker polls this for jobs)
# Use environment variable or default to EC2 public URL
BACKEND_API_URL = os.getenv("NEON_GOALS_API_URL", "https://goals.keycasey.com")
WORKER_API_KEY = os.getenv("WORKER_API_KEY", "")


def worker_headers() -> dict[str, str]:
    return {"X-Worker-Key": WORKER_API_KEY} if WORKER_API_KEY else {}

# Polling state
polling_task: Optional[asyncio.Task] = None
should_poll = True


def parse_scraper_output(listings: str) -> Any:
    """Parse scraper output as JSON, with legacy Python literal fallback."""
    try:
        return json.loads(listings)
    except json.JSONDecodeError:
        return ast.literal_eval(listings)


async def poll_for_jobs():
    """
    Background polling loop that periodically checks the backend for pending jobs.
    This avoids Tailscale TCP-over-DERP issues where backend can't connect to worker.
    Uses aiohttp for non-blocking async HTTP requests.
    Polls for both scraper jobs and extraction jobs.
    """
    global should_poll
    poll_interval = 30  # seconds

    logger.info("🔄 Polling task started - will poll every 30s")

    async with aiohttp.ClientSession() as session:
        while should_poll:
            try:
                logger.info("Polling for jobs...")

                # 1. Poll for scraper jobs
                async with session.post(
                    f"{BACKEND_API_URL}/api/scrapers/poll",
                    headers=worker_headers(),
                    timeout=aiohttp.ClientTimeout(total=10)
                ) as response:
                    if response.status in (200, 201):
                        data = await response.json()
                        job = data.get("job")

                        if job:
                            job_id = job.get("id")
                            goal_id = job.get("goalId")
                            search_term = job.get("searchTerm")
                            retailer_filters = job.get("retailerFilters")
                            category = job.get("category", "general")

                            logger.info(f"📋 Pulled scraper job {job_id} for goal {goal_id}: {search_term}")

                            if category == "vehicle":
                                # Build callback URL (worker calls back to backend)
                                callback_url = f"{BACKEND_API_URL}/api/scrapers/callback"

                                # Run all scrapers in background (sync function, run in thread pool)
                                asyncio.create_task(
                                    asyncio.to_thread(
                                        run_all_scrapers_and_callback,
                                        query=search_term,
                                        vehicle_filters=retailer_filters if retailer_filters else None,
                                        job_id=job_id,
                                        callback_url=callback_url,
                                        use_retailer_filters=bool(retailer_filters)
                                    )
                                )
                            else:
                                logger.warning(f"Unsupported category: {category}")
                    else:
                        logger.warning(f"Scraper poll failed with status {response.status}")

            except asyncio.TimeoutError:
                logger.warning("Scraper poll request timed out")
            except aiohttp.ClientError as e:
                logger.error(f"Scraper poll request failed: {e}")
            except Exception as e:
                logger.error(f"Scraper poll loop error: {e}")

            # 2. Poll for extraction jobs
            try:
                async with session.post(
                    f"{BACKEND_API_URL}/api/extraction/poll",
                    headers=worker_headers(),
                    timeout=aiohttp.ClientTimeout(total=10)
                ) as response:
                    if response.status in (200, 201):
                        data = await response.json()
                        job = data.get("job")

                        if job:
                            job_id = job.get("id")
                            url = job.get("url")
                            callback_url = job.get("callbackUrl")
                            progress_url = job.get("progressUrl")

                            logger.info(f"📦 Pulled extraction job {job_id} for URL: {url}")

                            # Run extraction in background
                            asyncio.create_task(
                                asyncio.to_thread(
                                    run_extraction,
                                    job_id=job_id,
                                    url=url,
                                    callback_url=callback_url,
                                    progress_url=progress_url,
                                )
                            )
                    else:
                        logger.debug(f"Extraction poll: no pending jobs (status {response.status})")
            except asyncio.TimeoutError:
                logger.warning("Extraction poll request timed out")
            except aiohttp.ClientError as e:
                logger.error(f"Extraction poll request failed: {e}")
            except Exception as e:
                logger.error(f"Extraction poll loop error: {e}")

            # Wait before next poll
            await asyncio.sleep(poll_interval)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Manage lifespan events - start polling on startup."""
    global polling_task

    # Startup
    global should_poll
    should_poll = os.getenv("WORKER_POLL_ENABLED", "true").strip().lower() == "true"
    if should_poll:
        logger.info("Worker starting queue polling every 30s")
        polling_task = asyncio.create_task(poll_for_jobs())
    else:
        logger.info("Worker starting in standby; queue polling is disabled")
        polling_task = None

    yield

    # Shutdown
    logger.info("🛑 Worker shutting down...")
    should_poll = False
    if polling_task:
        polling_task.cancel()
        try:
            await polling_task
        except asyncio.CancelledError:
            pass


app = FastAPI(title="Scraper Worker", version="0.1.0", lifespan=lifespan)


@app.middleware("http")
async def require_worker_auth(request: Request, call_next):
    if request.url.path in {"/", "/health"}:
        return await call_next(request)
    if not WORKER_API_KEY:
        return JSONResponse(status_code=503, content={"detail": "Worker authentication is not configured"})
    supplied = request.headers.get("x-worker-key", "")
    if not hmac.compare_digest(supplied, WORKER_API_KEY):
        return JSONResponse(status_code=401, content={"detail": "Invalid worker key"})
    return await call_next(request)

# Base directory for scrapers (relative to worker dir)
SCRAPER_BASE_DIR = os.getenv(
    "SCRAPER_BASE_DIR",
    str(Path(__file__).resolve().parent.parent),
)
SCRIPTS_BASE_DIR = os.path.join(SCRAPER_BASE_DIR, "scripts")
SCRAPER_PYTHON_BIN = os.getenv("SCRAPER_PYTHON_BIN", sys.executable)
CHROME_DEBUG_URL = os.getenv("CHROME_DEBUG_URL", "http://127.0.0.1:9222")

# VPN setup
try:
    sys.path.insert(0, SCRIPTS_BASE_DIR)
    from vpn_manager import create_vpn_manager
    VPN_AVAILABLE = True
    _vpn_manager = None
except ImportError:
    VPN_AVAILABLE = False
    _vpn_manager = None


def get_vpn_manager():
    """Get or create the global VPN manager instance."""
    global _vpn_manager
    if _vpn_manager is None and VPN_AVAILABLE:
        _vpn_manager = create_vpn_manager(total_configs=5, config_prefix="v")
    return _vpn_manager


def get_browser_launcher_prefix() -> list[str]:
    """
    Build the launcher prefix for browser-opening scrape jobs.

    Auto mode uses plain xvfb-run because Prime Run can crash Xvfb on some
    hosts even when it is installed. Use SCRAPER_BROWSER_LAUNCHER=prime-run to
    opt in on machines where that path is known-good.
    The SCRAPER_BROWSER_LAUNCHER env var can force `prime-run` or `xvfb-run`.
    """
    launcher_mode = os.getenv("SCRAPER_BROWSER_LAUNCHER", "auto").strip().lower()
    xvfb_args = ["xvfb-run", "--auto-servernum", "--server-args=-screen 0 1920x1080x24"]
    prime_run_available = shutil.which("prime-run") is not None

    if launcher_mode == "xvfb-run":
        return xvfb_args

    if launcher_mode == "prime-run":
        if prime_run_available:
            return ["prime-run", *xvfb_args]
        logger.warning(
            "SCRAPER_BROWSER_LAUNCHER=prime-run was requested, but prime-run is not installed; falling back to xvfb-run"
        )
        return xvfb_args

    return xvfb_args

# Scraper script mapping
SCRAPER_SCRIPTS: Dict[str, str] = {
    "cargurus-camoufox": "scrape-cargurus.py",
    "carmax": "scrape-carmax.py",
    "autotrader": "scrape-autotrader.py",
    "truecar": "scrape-truecar.py",
    "carvana": "scrape-carvana-interactive.py",
    # KBB deprecated - uses same Cox Automotive API as AutoTrader
}

try:
    from dspy_pipeline.config import DSPyConfig
    from dspy_pipeline.live_chat import (
        build_stream_completion_event,
        build_stream_events,
        build_stream_messages,
        run_live_chat,
    )
    DSPY_LIVE_AVAILABLE = True
except Exception:
    DSPyConfig = None
    build_stream_completion_event = None
    build_stream_events = None
    build_stream_messages = None
    run_live_chat = None
    DSPY_LIVE_AVAILABLE = False

# Note: All scrapers now rely on worker for VPN retry on bot detection
# Individual scrapers return None on bot detection, worker retries with VPN


def send_callback_with_retry(callback_url: str, data: dict, max_retries: int = 3) -> requests.Response:
    """
    Send callback with retry logic and increasing timeouts.

    Retries with increasing timeouts: 3s → 8s → 12s

    Args:
        callback_url: URL to send callback to
        data: JSON payload to send
        max_retries: Maximum number of retry attempts (default: 3)

    Returns:
        Response object from successful callback

    Raises:
        requests.exceptions.RequestException: If all retries fail
    """
    timeouts = [3, 8, 12]

    for attempt, timeout in enumerate(timeouts[:max_retries], 1):
        try:
            response = requests.post(
                callback_url,
                json=data,
                headers=worker_headers(),
                timeout=timeout
            )
            if response.status_code >= 400:
                logger.error(f"❌ Callback returned HTTP {response.status_code} on attempt {attempt}/{max_retries}: {response.text[:200]}")
                if attempt >= max_retries:
                    raise requests.exceptions.HTTPError(f"Callback failed with HTTP {response.status_code}")
                continue
            logger.info(f"✅ Callback succeeded on attempt {attempt} with {timeout}s timeout (HTTP {response.status_code})")
            return response
        except requests.exceptions.Timeout:
            logger.warning(f"⚠️ Callback attempt {attempt}/{max_retries} timed out after {timeout}s")
            if attempt >= max_retries:
                logger.error(f"❌ Callback failed after {max_retries} attempts (timeouts: {timeouts[:max_retries]})")
                raise
        except requests.exceptions.RequestException as e:
            logger.error(f"❌ Callback error on attempt {attempt}/{max_retries}: {e}")
            if attempt >= max_retries:
                raise
            # For non-timeout errors, still retry but log the error


def run_scraper_and_callback(
    scraper_name: str,
    query: str,
    vehicle_filters: Optional[Dict[str, Any]],
    job_id: str,
    callback_url: str
) -> None:
    """
    Run the scraper in a Kitty window and send results back via callback.

    This function runs in a background task after the HTTP response is sent.
    """
    try:
        logger.info(f"Starting scraper: {scraper_name} for job {job_id}")

        # Get the script path
        script_name = SCRAPER_SCRIPTS.get(scraper_name)
        if not script_name:
            raise ValueError(f"Unknown scraper: {scraper_name}")

        script_path = os.path.join(SCRIPTS_BASE_DIR, script_name)

        if not os.path.exists(script_path):
            raise FileNotFoundError(f"Script not found: {script_path}")

        python_bin = SCRAPER_PYTHON_BIN
        browser_launcher = get_browser_launcher_prefix()

        # Different scrapers expect different parameter formats
        import json as json_mod

        if scraper_name == "autotrader" and vehicle_filters:
            # AutoTrader: LLM generates URL string directly
            # Check if it's a URL (new format) or needs adapter (old format)
            if isinstance(vehicle_filters, str) and vehicle_filters.startswith('http'):
                # New format: URL string directly
                scraper_input = vehicle_filters
            else:
                # Old format: structured data, use adapter
                scraper_input = json_mod.dumps({"structured": vehicle_filters})
            command = [
                *browser_launcher,
                python_bin, script_path, scraper_input, "10"
            ]
        elif scraper_name in ["cargurus-camoufox", "truecar", "carmax", "carvana"] and vehicle_filters:
            # These scrapers expect dict with their specific keys - pass JSON directly
            filters_json = json_mod.dumps(vehicle_filters)
            command = [
                *browser_launcher,
                python_bin, script_path, filters_json, "10"
            ]
        else:
            # Fallback to plain query string for scrapers without filters
            command = [
                *browser_launcher,
                python_bin, script_path, f"'{query}'", "10"
            ]

        logger.info(f"Running command: {' '.join(command)}")

        # Run the scraper and capture output
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=300,  # 5 minute timeout (60s wait + scraping)
            env={
                **os.environ,
                "XAUTHORITY": os.environ.get("XAUTHORITY", str(Path.home() / ".Xauthority")),
            }
        )

        # Wait a moment for scraper to finish writing to temp file
        import time
        time.sleep(2)

        if result.returncode != 0:
            error_msg = result.stderr or "Unknown error"
            logger.error(f"Scraper failed: {error_msg}")

            # Send error callback with retry
            send_callback_with_retry(
                callback_url,
                {
                    "jobId": job_id,
                    "scraper": scraper_name,
                    "status": "error",
                    "error": error_msg,
                    "data": None
                }
            )
            return

        # Parse the JSON output
        try:
            listings = result.stdout.strip()
            if not listings:
                # Try to read from temp file as fallback
                import glob
                temp_files = glob.glob("/tmp/scraper_output_*.json")
                if temp_files:
                    # Get the most recently modified file
                    latest_file = max(temp_files, key=os.path.getmtime)
                    with open(latest_file, 'r') as f:
                        listings = f.read().strip()
                    logger.info(f"Recovered output from temp file: {latest_file}")
                    # Clean up temp file
                    os.remove(latest_file)

            if not listings:
                raise ValueError("Empty output from scraper")

            data = parse_scraper_output(listings)

            if isinstance(data, list) and len(data) > 0 and isinstance(data[0], dict) and "error" in data[0]:
                raise ValueError(data[0]["error"])

            logger.info(f"Scraper returned {len(data)} listings")

            # Send success callback with retry
            send_callback_with_retry(
                callback_url,
                {
                    "jobId": job_id,
                    "scraper": scraper_name,
                    "status": "success",
                    "error": None,
                    "data": data
                }
            )

        except Exception as e:
            logger.error(f"Failed to parse scraper output: {e}")

            # Send error callback with retry
            send_callback_with_retry(
                callback_url,
                {
                    "jobId": job_id,
                    "scraper": scraper_name,
                    "status": "error",
                    "error": str(e),
                    "data": None
                }
            )

    except subprocess.TimeoutExpired:
        error_msg = f"Scraper timeout after 180 seconds"
        logger.error(error_msg)

        send_callback_with_retry(
            callback_url,
            {
                "jobId": job_id,
                "scraper": scraper_name,
                "status": "error",
                "error": error_msg,
                "data": None
            }
        )

    except Exception as e:
        logger.error(f"Failed to run scraper: {e}")

        try:
            send_callback_with_retry(
                callback_url,
                {
                    "jobId": job_id,
                    "scraper": scraper_name,
                    "status": "error",
                    "error": str(e),
                    "data": None
                }
            )
        except Exception as callback_error:
            logger.error(f"Failed to send error callback after retries: {callback_error}")


@app.get("/health")
async def health_check():
    """Health check endpoint for systemd monitoring."""
    return {"status": "healthy", "service": "scraper-worker"}


@app.post("/dspy/chat")
async def dspy_chat(request: Request):
    """Run a DSPy-backed chat turn and return the full response payload."""
    if not DSPY_LIVE_AVAILABLE or run_live_chat is None:
        raise HTTPException(status_code=503, detail="DSPy live chat is unavailable")

    body = await request.json()

    try:
        result = await asyncio.to_thread(run_live_chat, body)
        response = result.to_dict()
        response["metadata"] = response.get("metadata") or {}
        response["content"] = result.content
        return response
    except Exception as exc:
        logger.error(f"DSPy live chat failed: {exc}")
        raise HTTPException(status_code=503, detail=str(exc))


@app.post("/dspy/chat/stream")
async def dspy_chat_stream(request: Request):
    """Stream a DSPy-backed chat turn using SSE-compatible JSON chunks."""
    if (
        not DSPY_LIVE_AVAILABLE
        or run_live_chat is None
        or build_stream_completion_event is None
        or build_stream_messages is None
        or DSPyConfig is None
    ):
        raise HTTPException(status_code=503, detail="DSPy live chat is unavailable")

    body = await request.json()

    async def event_stream():
        from openai import AsyncOpenAI

        config = DSPyConfig.from_env()
        if not config.openai_api_key:
            raise HTTPException(status_code=503, detail="OPENAI_API_KEY is required for DSPy streaming")

        model_name = config.student_model.split("/", 1)[1] if "/" in config.student_model else config.student_model
        messages = build_stream_messages(body)
        client = AsyncOpenAI(api_key=config.openai_api_key)
        streamed_parts: list[str] = []

        try:
            stream = await client.chat.completions.create(
                model=model_name,
                messages=messages,
                stream=True,
            )

            async for chunk in stream:
                if await request.is_disconnected():
                    return

                delta = chunk.choices[0].delta.content if chunk.choices else ""
                if not delta:
                    continue

                streamed_parts.append(delta)
                yield f"data: {json.dumps({'content': delta, 'done': False})}\n\n"

            if await request.is_disconnected():
                return

            metadata_result = await asyncio.to_thread(run_live_chat, body)
            final_event = build_stream_completion_event("".join(streamed_parts), metadata_result)
            yield f"data: {json.dumps(final_event)}\n\n"
        except asyncio.CancelledError:
            return
        except Exception as exc:
            logger.error(f"DSPy live chat stream failed: {exc}")
            yield f"data: {json.dumps({'content': '', 'done': True, 'error': str(exc)})}\n\n"

    return StreamingResponse(event_stream(), media_type="text/event-stream")


@app.post("/run/{scraper_name}")
async def trigger_scraper(
    scraper_name: str,
    request: Request,
    background_tasks: BackgroundTasks
):
    """
    Trigger a scraper to run in a Kitty terminal window.

    The scraper runs asynchronously and calls back with results when complete.
    Now supports retailer-specific LLM filters for better accuracy.
    """
    # Validate scraper name
    if scraper_name not in SCRAPER_SCRIPTS:
        raise HTTPException(
            status_code=400,
            detail=f"Unknown scraper: {scraper_name}. Available: {list(SCRAPER_SCRIPTS.keys())}"
        )

    # Get request body
    body = await request.json()

    job_id = body.get("jobId")
    query = body.get("query")
    vehicle_filters = body.get("vehicleFilters")
    use_retailer_filters = body.get("useRetailerFilters", False)

    if not job_id:
        raise HTTPException(status_code=400, detail="Missing required field: jobId")

    if not query:
        raise HTTPException(status_code=400, detail="Missing required field: query")

    # Extract retailer-specific filters if provided
    scraper_filters = vehicle_filters
    if use_retailer_filters and vehicle_filters and "retailers" in vehicle_filters:
        # Map scraper names to retailer keys in LLM output
        retailer_key_map = {
            "cargurus-camoufox": "cargurus",
            "carmax": "carmax",
            "autotrader": "autotrader",
            "truecar": "truecar",
            "carvana": "carvana",
        }
        retailer_key = retailer_key_map.get(scraper_name, scraper_name)
        retailer_data = vehicle_filters["retailers"].get(retailer_key)

        if retailer_data and "filters" in retailer_data:
            scraper_filters = retailer_data["filters"]
            logger.info(f"Using LLM-generated filters for {scraper_name}")
        else:
            scraper_filters = None

    # Build callback URL from origin IP
    origin_ip = request.client.host
    callback_url = f"http://{origin_ip}:3001/api/scrapers/callback"

    logger.info(f"Dispatching scraper: {scraper_name} for job {job_id}")
    logger.info(f"Query: {query}")
    logger.info(f"Callback URL: {callback_url}")

    # Add background task to run scraper
    background_tasks.add_task(
        run_scraper_and_callback,
        scraper_name,
        query,
        scraper_filters,
        job_id,
        callback_url
    )

    return {
        "status": "dispatched",
        "jobId": job_id,
        "scraper": scraper_name,
        "useRetailerFilters": use_retailer_filters,
        "message": f"Scraper {scraper_name} is running in background"
    }


@app.post("/run-all")
async def trigger_all_scrapers(
    request: Request,
    background_tasks: BackgroundTasks
):
    """
    Run all vehicle scrapers in parallel and combine results into one callback.

    This is the preferred method for vehicle searches as it aggregates results
    from all sources (CarGurus, CarMax, AutoTrader, TrueCar, Carvana).

    Now supports retailer-specific LLM filters for better accuracy.
    """
    # Get request body
    body = await request.json()

    job_id = body.get("jobId")
    query = body.get("query")
    vehicle_filters = body.get("vehicleFilters")
    use_retailer_filters = body.get("useRetailerFilters", False)

    if not job_id:
        raise HTTPException(status_code=400, detail="Missing required field: jobId")

    if not query:
        raise HTTPException(status_code=400, detail="Missing required field: query")

    # Build callback URL from origin IP
    origin_ip = request.client.host
    callback_url = f"http://{origin_ip}:3001/api/scrapers/callback"

    logger.info(f"Dispatching ALL scrapers for job {job_id}")
    logger.info(f"Query: {query}")
    logger.info(f"Callback URL: {callback_url}")
    if use_retailer_filters and vehicle_filters:
        retailer_count = len(vehicle_filters.get("retailers", {}))
        logger.info(f"Using retailer-specific LLM filters for {retailer_count} retailers")

    # Add background task to run all scrapers
    background_tasks.add_task(
        run_all_scrapers_and_callback,
        query,
        vehicle_filters,
        job_id,
        callback_url,
        use_retailer_filters
    )

    return {
        "status": "dispatched",
        "jobId": job_id,
        "scrapers": list(SCRAPER_SCRIPTS.keys()),
        "useRetailerFilters": use_retailer_filters,
        "message": f"Running all {len(SCRAPER_SCRIPTS)} scrapers in background"
    }


def run_all_scrapers_and_callback(
    query: str,
    vehicle_filters: Optional[Dict[str, Any]],
    job_id: str,
    callback_url: str,
    use_retailer_filters: bool = False
) -> None:
    """
    Run all scrapers in parallel and combine results into one callback.

    Args:
        query: Natural language search query
        vehicle_filters: Either generic filters or retailer-specific LLM filters
        job_id: Job ID for tracking
        callback_url: URL to send results back to
        use_retailer_filters: If True, vehicle_filters contains retailer-specific filters
    """
    import asyncio
    import concurrent.futures

    all_results = []
    errors = []

    logger.info(f"Starting all scrapers for job {job_id}")
    if use_retailer_filters and vehicle_filters:
        logger.info(f"Using retailer-specific LLM filters")

    # Run all scrapers sequentially (one at a time) for better debugging
    for scraper_name in SCRAPER_SCRIPTS.keys():
        logger.info(f"Starting {scraper_name}...")
        # Add breathing room between scraper launches
        import time
        time.sleep(2)

        try:
            # Extract retailer-specific filters if available
            scraper_filters = None
            if use_retailer_filters and vehicle_filters and "retailers" in vehicle_filters:
                # Map scraper names to retailer keys in LLM output
                retailer_key_map = {
                    "cargurus-camoufox": "cargurus",
                    "carmax": "carmax",
                    "autotrader": "autotrader",
                    "truecar": "truecar",
                    "carvana": "carvana",
                }
                retailer_key = retailer_key_map.get(scraper_name, scraper_name)
                retailer_data = vehicle_filters["retailers"].get(retailer_key)

                if retailer_data:
                    # Unwrap {"filters": {...}} envelope if present
                    # AutoTrader is a URL string, others are dicts
                    if isinstance(retailer_data, dict) and "filters" in retailer_data:
                        scraper_filters = retailer_data["filters"]
                    else:
                        scraper_filters = retailer_data
                    logger.info(f"Using LLM-generated filters for {scraper_name}")
                else:
                    # Fall back to generic filters if retailer not found
                    scraper_filters = None
                    logger.warning(f"No LLM filters for {retailer_key}, using query")

            result = run_single_scraper(
                scraper_name,
                query,
                scraper_filters,
                job_id
            )
            if result and len(result) > 0:
                all_results.extend(result)
                logger.info(f"✅ {scraper_name}: {len(result)} listings")
            else:
                logger.warn(f"⚠️ {scraper_name}: No results")
        except Exception as e:
            error_msg = f"{scraper_name}: {str(e)}"
            errors.append(error_msg)
            logger.error(f"❌ {error_msg}")

    logger.info(f"Total listings from all scrapers: {len(all_results)}")

    # Cleanup: Disable ALL VPNs after all scrapers finish
    # This returns to residential IP for next job
    vpn = get_vpn_manager()
    if vpn:
        logger.info("Cleaning up ALL VPNs after job finished, returning to residential IP...")
        vpn.cleanup_all()

    # Send combined callback with retry
    try:
        if len(all_results) > 0:
            send_callback_with_retry(
                callback_url,
                {
                    "jobId": job_id,
                    "scraper": "all",
                    "status": "success",
                    "error": None,
                    "data": all_results
                }
            )
            logger.info(f"✅ Sent combined callback with {len(all_results)} listings")
        else:
            # No results from any scraper
            error_message = f"No listings found. Errors: {'; '.join(errors) if errors else 'All scrapers returned empty'}"
            send_callback_with_retry(
                callback_url,
                {
                    "jobId": job_id,
                    "scraper": "all",
                    "status": "error",
                    "error": error_message,
                    "data": None
                }
            )
            logger.error(f"❌ Sent error callback: {error_message}")

    except Exception as callback_error:
        logger.error(f"Failed to send callback after retries: {callback_error}")


def run_single_scraper(
    scraper_name: str,
    query: str,
    vehicle_filters: Optional[Dict[str, Any]],
    job_id: str,
    use_vpn: bool = False
) -> list:
    """
    Run a single scraper and return its results (without callback).

    Used by run_all_scrapers_and_callback to run scrapers in parallel.
    Handles bot detection and automatically retries with VPN rotation.
    """
    max_vpn_retries = 3
    vpn = get_vpn_manager() if VPN_AVAILABLE else None

    for attempt in range(max_vpn_retries + 1):
        should_use_vpn = use_vpn or (attempt > 0 and vpn)

        if attempt > 0 and vpn:
            logger.info(f"{scraper_name}: Bot detected, rotating VPN (attempt {attempt}/{max_vpn_retries})...")
            vpn.rotate_vpn()
            import time
            time.sleep(3)  # Give VPN time to settle

        try:
            logger.info(f"Starting scraper: {scraper_name}" + (f" (VPN: {vpn.current_interface})" if should_use_vpn else ""))

            # Get the script path
            script_name = SCRAPER_SCRIPTS.get(scraper_name)
            if not script_name:
                raise ValueError(f"Unknown scraper: {scraper_name}")

            script_path = os.path.join(SCRIPTS_BASE_DIR, script_name)

            if not os.path.exists(script_path):
                raise FileNotFoundError(f"Script not found: {script_path}")

            python_bin = SCRAPER_PYTHON_BIN
            browser_launcher = get_browser_launcher_prefix()

            # Different scrapers expect different parameter formats
            import json as json_mod

            if scraper_name == "autotrader" and vehicle_filters:
                # AutoTrader: LLM generates URL string directly
                # Check if it's a URL (new format) or needs adapter (old format)
                if isinstance(vehicle_filters, str) and vehicle_filters.startswith('http'):
                    # New format: URL string directly
                    scraper_input = vehicle_filters
                else:
                    # Old format: structured data, use adapter
                    scraper_input = json_mod.dumps({"structured": vehicle_filters})
                command = [
                    *browser_launcher,
                    python_bin, script_path, scraper_input, "10"
                ]
            elif scraper_name in ["cargurus-camoufox", "truecar", "carmax", "carvana"] and vehicle_filters:
                # These scrapers expect dict with their specific keys - pass JSON directly
                filters_json = json_mod.dumps(vehicle_filters)
                command = [
                    *browser_launcher,
                    python_bin, script_path, filters_json, "10"
                ]
            else:
                # Fallback to plain query string for scrapers without filters
                command = [
                    *browser_launcher,
                    python_bin, script_path, f"'{query}'", "10"
                ]

            logger.info(f"Running command: {' '.join(command)}")

            # Run the scraper and capture output
            result = subprocess.run(
                command,
                capture_output=True,
                text=True,
                timeout=300,  # 5 minute timeout (60s wait + scraping) per scraper
                env={
                    **os.environ,
                    "DISPLAY": os.environ.get("DISPLAY", ":0"),
                    "XAUTHORITY": os.environ.get("XAUTHORITY", str(Path.home() / ".Xauthority")),
                }
            )

            # Wait a moment for scraper to finish writing to temp file
            import time
            time.sleep(2)

            if result.returncode != 0:
                error_msg = result.stderr or "Unknown error"
                logger.error(f"Scraper {scraper_name} failed: {error_msg}")

                # Check for bot detection indicators in stderr
                bot_indicators = ["403", "forbidden", "access denied", "bot detected", "blocked"]
                if any(indicator.lower() in error_msg.lower() for indicator in bot_indicators):
                    if attempt < max_vpn_retries and vpn:
                        logger.warning(f"{scraper_name}: Bot detection detected, will retry with VPN...")
                        continue  # Retry with VPN
                    return []

                return []

            # Parse the JSON output
            listings = result.stdout.strip()
            if not listings:
                logger.warn(f"Empty output from {scraper_name}")
                # Try to read from temp file as fallback
                try:
                    import glob
                    temp_files = glob.glob("/tmp/scraper_output_*.json")
                    if temp_files:
                        # Get the most recently modified file
                        latest_file = max(temp_files, key=os.path.getmtime)
                        with open(latest_file, 'r') as f:
                            listings = f.read().strip()
                        logger.info(f"Recovered output from temp file for {scraper_name}: {latest_file}")
                        # Clean up temp file
                        os.remove(latest_file)
                except Exception as e:
                    logger.warn(f"Could not read from temp file: {e}")

                if not listings:
                    return []

            data = parse_scraper_output(listings)

            # Check for bot detection in scraper output
            if data is None:
                logger.warning(f"{scraper_name}: Returned None (bot detection)")
                if attempt < max_vpn_retries and vpn:
                    continue  # Retry with VPN
                return []

            # Check for error dict (scraper returned {"error": "..."} directly)
            if isinstance(data, dict) and "error" in data:
                logger.warning(f"{scraper_name} returned error dict: {data['error']}")
                return []

            if isinstance(data, list) and len(data) > 0 and isinstance(data[0], dict):
                if "error" in data[0]:
                    error = data[0]["error"]
                    logger.error(f"{scraper_name} returned error: {error}")

                    # Check for bot detection in error message
                    bot_indicators = ["403", "forbidden", "bot", "blocked", "access denied", "restricted"]
                    if any(indicator.lower() in error.lower() for indicator in bot_indicators):
                        if attempt < max_vpn_retries and vpn:
                            logger.warning(f"{scraper_name}: Bot detection in error, will retry with VPN...")
                            continue  # Retry with VPN
                    return []

            logger.info(f"{scraper_name} returned {len(data) if data else 0} listings")
            return data if data else []

        except subprocess.TimeoutExpired:
            logger.error(f"{scraper_name} timeout after 300 seconds")
            return []
        except Exception as e:
            logger.error(f"Failed to run {scraper_name}: {e}")
            return []

    # All retries exhausted
    logger.error(f"{scraper_name}: All {max_vpn_retries + 1} attempts failed")
    return []


# Request models for extract endpoint
class ExtractRequest(BaseModel):
    jobId: str
    url: str
    callbackUrl: str
    progressUrl: Optional[str] = None


def resolve_progress_url(callback_url: str, progress_url: Optional[str] = None) -> str:
    if progress_url:
        return progress_url
    if callback_url.endswith("/callback"):
        return f"{callback_url[:-len('/callback')]}/progress"
    raise ValueError("progressUrl is required when callbackUrl has no /callback suffix")


def run_extraction(
    job_id: str,
    url: str,
    callback_url: str,
    progress_url: Optional[str] = None,
) -> None:
    """
    Run Claude CLI to extract product data from a URL.

    Spawns Claude CLI with chrome-devtools MCP to:
    1. Navigate to the URL
    2. Handle popups/cookie banners
    3. Take a screenshot
    4. Extract product info (name, price, image)

    Sends progress updates to progressUrl and the final result to callbackUrl.
    """
    logger.info(f"Starting extraction for job {job_id}: {url}")
    resolved_progress_url = resolve_progress_url(callback_url, progress_url)

    extraction_prompt = f"""You are a product data extractor. Extract product info from this URL.

URL: {url}

Steps:
1. Use chrome-devtools MCP to navigate to the URL
2. Handle any popups, cookie banners, age verification by dismissing them
3. Wait for the page to fully load (images visible)
4. Take a screenshot of the page
5. Analyze the screenshot to identify: product name, price, main product image
6. Extract the main product image URL from the DOM
7. Return ONLY valid JSON

Return: {{"success": true, "name": "...", "price": 45.00, "imageUrl": "https://...", "currency": "USD"}}
Or on error: {{"success": false, "error": "..."}}"""

    # Send initial progress
    try:
        requests.post(
            resolved_progress_url,
            json={"jobId": job_id, "status": "started", "message": "Starting extraction..."},
            headers=worker_headers(),
            timeout=5
        )
    except Exception as e:
        logger.warning(f"Failed to send progress update: {e}")

    if os.getenv("WORKER_EXTRACTION_PROVIDER", "claude") == "codex":
        from codex_extraction import extract_from_evidence
        from product_page import fetch_product_evidence

        try:
            evidence = asyncio.run(fetch_product_evidence(url))
            result = extract_from_evidence(evidence, executable=os.getenv("WORKER_CODEX_BIN", "codex"))
        except Exception as exc:
            logger.warning("Codex extraction for job %s failed: %s", job_id, type(exc).__name__)
            result = {"success": False, "error": "Codex extraction failed"}
        try:
            send_callback_with_retry(callback_url, {
                "jobId": job_id,
                "status": "complete" if result["success"] else "error",
                "result": result,
            })
        except Exception:
            logger.exception("Failed to send Codex extraction callback for job %s", job_id)
        return

    try:
        # Create temporary MCP config for chrome-devtools
        mcp_config = {
            "mcpServers": {
                "chrome-devtools": {
                    "type": "stdio",
                    "command": "npx",
                    "args": ["-y", "chrome-devtools-mcp@latest", "--browserUrl", CHROME_DEBUG_URL],
                    "env": {}
                }
            }
        }

        # Write MCP config to temp file
        mcp_config_path = f"/tmp/mcp-config-{job_id}.json"
        with open(mcp_config_path, "w") as f:
            json.dump(mcp_config, f)

        # Build Claude CLI command with MCP config and allowed tools
        # Note: Pass prompt via stdin when using --print
        claude_command = [
            "claude",
            "--print",  # Non-interactive mode
            "--verbose",  # Required for stream-json output
            "--output-format", "stream-json",
            "--include-partial-messages",
            "--mcp-config", mcp_config_path,
            "--allowedTools", "mcp__chrome-devtools__*",
        ]

        logger.info(f"Running Claude CLI for job {job_id}")

        # Set environment for Claude config
        env = {
            **os.environ,
            "CLAUDE_CONFIG_DIR": os.getenv(
                "CLAUDE_CONFIG_DIR",
                str(Path.home() / ".claude"),
            ),
        }

        # Run Claude CLI and stream output, passing prompt via stdin
        process = subprocess.Popen(
            claude_command,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.PIPE,
            text=True,
            env=env
        )

        # Write prompt to stdin
        process.stdin.write(extraction_prompt)
        process.stdin.close()

        final_result = None
        last_progress_time = time.time()

        # Process streaming JSON output
        for line in process.stdout:
            line = line.strip()
            if not line:
                continue

            try:
                data = json.loads(line)

                # Check for partial messages (progress updates)
                if data.get("type") == "assistant" and "message" in data:
                    content = data["message"].get("content", "")
                    if content:
                        # Send progress update (throttled to every 2 seconds)
                        if time.time() - last_progress_time > 2:
                            try:
                                requests.post(
                                    resolved_progress_url,
                                    json={
                                        "jobId": job_id,
                                        "status": "in_progress",
                                        "message": content[:200]  # Truncate long messages
                                    },
                                    headers=worker_headers(),
                                    timeout=5
                                )
                                last_progress_time = time.time()
                            except Exception as e:
                                logger.warning(f"Failed to send progress update: {e}")

                # Check for final result
                if data.get("type") == "result":
                    result_text = data.get("result", "")
                    # Try to parse JSON from the result
                    try:
                        # Look for JSON in the response
                        json_start = result_text.find("{")
                        json_end = result_text.rfind("}") + 1
                        if json_start != -1 and json_end > json_start:
                            json_str = result_text[json_start:json_end]
                            final_result = json.loads(json_str)
                    except json.JSONDecodeError:
                        logger.warning(f"Could not parse JSON from result: {result_text[:200]}")
                        final_result = {"success": False, "error": "Failed to parse extraction result"}

            except json.JSONDecodeError:
                # Non-JSON line, skip
                continue

        # Wait for process to complete
        process.wait(timeout=300)  # 5 minute timeout

        if process.returncode != 0:
            stderr = process.stderr.read()
            logger.error(f"Claude CLI failed for job {job_id}: {stderr}")
            final_result = {"success": False, "error": f"Claude CLI error: {stderr[:200]}"}

        # Send final callback
        if final_result is None:
            final_result = {"success": False, "error": "No result from Claude CLI"}

        logger.info(f"Extraction complete for job {job_id}: {final_result}")

        send_callback_with_retry(
            callback_url,
            {
                "jobId": job_id,
                "status": "complete",
                "result": final_result
            }
        )

    except subprocess.TimeoutExpired:
        logger.error(f"Extraction timeout for job {job_id}")
        try:
            send_callback_with_retry(
                callback_url,
                {
                    "jobId": job_id,
                    "status": "error",
                    "result": {"success": False, "error": "Extraction timeout after 5 minutes"}
                }
            )
        except Exception as e:
            logger.error(f"Failed to send timeout callback: {e}")

    except Exception as e:
        logger.error(f"Extraction failed for job {job_id}: {e}")
        try:
            send_callback_with_retry(
                callback_url,
                {
                    "jobId": job_id,
                    "status": "error",
                    "result": {"success": False, "error": str(e)}
                }
            )
        except Exception as e:
            logger.error(f"Failed to send error callback: {e}")

    finally:
        # Cleanup temp MCP config file
        mcp_config_path = f"/tmp/mcp-config-{job_id}.json"
        if os.path.exists(mcp_config_path):
            os.remove(mcp_config_path)
            logger.debug(f"Cleaned up temp MCP config: {mcp_config_path}")


@app.post("/extract")
async def extract_product(
    request: ExtractRequest,
    background_tasks: BackgroundTasks
):
    """
    Extract product data from a URL using Claude CLI with chrome-devtools MCP.

    Accepts:
        - jobId: Unique identifier for tracking
        - url: URL to extract product data from
        - callbackUrl: URL to receive progress updates and final result

    The extraction runs in background and sends:
        - Progress updates to {callbackUrl}/progress
        - Final result to {callbackUrl}

    Returns immediately with dispatch status.
    """
    job_id = request.jobId
    url = request.url
    callback_url = request.callbackUrl
    progress_url = request.progressUrl

    logger.info(f"Dispatching extraction for job {job_id}: {url}")
    logger.info(f"Callback URL: {callback_url}")

    # Add background task to run extraction
    background_tasks.add_task(
        run_extraction,
        job_id,
        url,
        callback_url,
        progress_url,
    )

    return {
        "status": "dispatched",
        "jobId": job_id
    }


@app.get("/")
async def root():
    """Root endpoint with service information."""
    return {
        "service": "Scraper Worker",
        "version": "0.1.0",
        "available_scrapers": list(SCRAPER_SCRIPTS.keys()),
        "endpoints": {
            "health": "/health",
            "run_scraper": "/run/{scraper_name}",
            "run_all": "/run-all",
            "extract": "/extract",
            "docs": "/docs"
        }
    }


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=5000)
