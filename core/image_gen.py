r"""
Sentinel - Görsel üretim eklentisi (core/image_gen.py)

Mimari: sd-cli.exe WINDOWS tarafında (OneDrive altındaki klasörlerde) çalışıyor,
Python WSL tarafında çalışıyor. Bu yüzden akış iki adımlı:

  1. subprocess ile Windows tarafında sd-cli.exe'yi tetikle, çıktıyı YİNE
     Windows tarafında (sd_sources klasörünün içine) yazdır.
  2. O dosyayı /mnt/c/... üzerinden WSL tarafından okuyup, main.py'ın
     bulunduğu klasördeki pictures/ altına kopyala.

UNC path hatasından kaçınma: subprocess çağrısına cwd olarak GERÇEK bir
Windows dizini (sd_sources'ın kendisi) veriliyor. WSL'in \\wsl.localhost\...
yolu hiçbir zaman Windows tarafına cwd olarak geçmiyor, Steam'de yaşanan
hata bu yüzden burada oluşmuyor.

Ortam değişkenleri (export ile ayarla, kod içinde sabit yol yok):
  SD_CLI_PATH    - sd-cli.exe'nin Windows yolu
                   örn: C:\\Users\\asdkr\\OneDrive\\Belgeler\\sd_sources\\sd-cli.exe
  SD_MODELS_DIR  - üç model dosyasının bulunduğu Windows klasörü
                   örn: C:\\Users\\asdkr\\OneDrive\\Belgeler\\ai_sources

Model dosya adlarının TAM OLARAK şu isimlerde olduğu varsayılıyor:
  z_image_turbo-Q4_0.gguf
  Qwen3-4B-Instruct-2507-Q4_K_M.gguf
  ae.safetensors
Farklıysa aşağıdaki sabitleri güncelle.
"""
import ntpath
import os
import re
import shutil
import subprocess
import threading
import time
from typing import Optional

import requests

from core import telegram_bot
from core.logs import log

DIFFUSION_MODEL_FILENAME = "z_image_turbo-Q4_0.gguf"
LLM_FILENAME = "Qwen3-4B-Instruct-2507-Q4_K_M.gguf"
VAE_FILENAME = "ae.safetensors"

# Sabit bir wall-clock timeout yerine "durgunluk" mantığı: sd-cli çıktı üretmeye
# devam ettiği sürece bekle, sadece STALL_TIMEOUT kadar süre HİÇ yeni satır
# gelmezse gerçekten takıldığını varsay. MAX_TOTAL_SECONDS ise her ihtimale
# karşı mutlak bir üst sınır (güvenlik ağı).
STALL_TIMEOUT_SECONDS = 90
MAX_TOTAL_SECONDS = 900

# Görsel üretmeden önce Ollama modelini VRAM'den boşaltmak için - main.py'daki
# MODEL_NAME ile eşleşmeli. main.py'a dokunmamak için burada AYRI tutuluyor,
# değiştirirsen ikisini de güncellemen gerekir.
OLLAMA_MODEL_NAME = os.environ.get("OLLAMA_MODEL_NAME", "qwen3-coder:30b")
OLLAMA_UNLOAD_WAIT_SECONDS = 30

# main.py'ın bulunduğu proje kökü (bu dosya core/ altında olduğu için bir üst dizin)
_PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
PICTURES_DIR = os.path.join(_PROJECT_ROOT, "pictures")


# Ortam değişkeni yoksa denenecek bilinen yerler (Windows'ta doğrudan çalışma).
_DEFAULT_SD_CLI = os.path.join(os.path.expanduser("~"), "OneDrive", "Belgeler", "sd_sources", "sd-cli.exe")
_DEFAULT_MODELS_DIR = os.path.join(os.path.expanduser("~"), "OneDrive", "Belgeler", "ai_sources")


def resolve_config() -> tuple:
    """(sd_cli, models_dir) ya da (None, None). Önce ortam değişkenleri, sonra bilinen yollar."""
    sd_cli = os.environ.get("SD_CLI_PATH")
    models_dir = os.environ.get("SD_MODELS_DIR")
    if not sd_cli and os.path.isfile(_DEFAULT_SD_CLI):
        sd_cli = _DEFAULT_SD_CLI
    if not models_dir and os.path.isfile(os.path.join(_DEFAULT_MODELS_DIR, DIFFUSION_MODEL_FILENAME)):
        models_dir = _DEFAULT_MODELS_DIR
    return (sd_cli, models_dir) if sd_cli and models_dir else (None, None)


def _cuda_runtime_dir(sd_cli_dir: str) -> Optional[str]:
    """sd-cli'nin yanında cudart64_12.dll yoksa onu taşıyan bir klasör bulur (SD_CUDA_DIR, sonra Ollama)."""
    if os.path.isfile(os.path.join(sd_cli_dir, "cudart64_12.dll")):
        return None
    for d in (os.environ.get("SD_CUDA_DIR"),
              os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs", "Ollama", "lib", "ollama", "cuda_v12")):
        if d and os.path.isfile(os.path.join(d, "cudart64_12.dll")):
            return d
    return None


def _vram_budget_gib() -> Optional[str]:
    """Boş VRAM'e göre sd-cli bütçesi (GiB). Photoshop ~3.5 GB tutarken bütçesiz çalışma
    'available 0.00 MB' ile düşüyordu; bütçe verilince sd-cli grafiği parçalara bölüp sığdırıyor.
    Boş VRAM bolsa (>= 6 GiB) bütçe gerekmez -> None."""
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=10,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
        free_gib = int(out.split()[0]) / 1024
    except Exception:
        return None
    if free_gib >= 6:
        return None
    return f"{max(1.5, free_gib - 1.0):.1f}"


def _win_to_wsl_path(win_path: str) -> str:
    """'C:\\Users\\x\\y' -> '/mnt/c/Users/x/y'"""
    win_path = win_path.strip().strip('"')
    if os.name == "nt":
        return win_path  # Windows'ta doğrudan çalışırken yol olduğu gibi kalır
    m = re.match(r"^([A-Za-z]):\\(.*)$", win_path)
    if not m:
        return win_path  # zaten WSL yolu gibi görünüyor, olduğu gibi bırak
    drive, rest = m.group(1).lower(), m.group(2)
    rest = rest.replace("\\", "/")
    return f"/mnt/{drive}/{rest}"


def _find_ollama_host() -> Optional[str]:
    """main.py'daki find_ollama_host ile aynı mantık, ama main.py'a bağımlı
    olmamak için burada ayrıca (best-effort, hata fırlatmadan) tutuluyor."""
    candidates = ["http://localhost:11434", "http://127.0.0.1:11434"]

    try:
        result = subprocess.run(
            ["ip", "route", "show", "default"],
            capture_output=True,
            text=True,
            timeout=2,
        )
        for line in result.stdout.splitlines():
            parts = line.split()
            if "default" in parts:
                candidates.append(f"http://{parts[parts.index('via') + 1]}:11434")
    except Exception:
        pass

    for url in candidates:
        try:
            r = requests.get(f"{url}/api/tags", timeout=2)
            if r.ok:
                return url
        except requests.exceptions.RequestException:
            continue

    return None


def _unload_ollama_model() -> None:
    """Görsel üretim öncesi Ollama modelini VRAM'den boşaltmayı dener. Tamamen
    best-effort: bulunamaz/başarısız olursa üretim yine de devam eder, sadece
    VRAM paylaşımlı kaldığı için yavaş/hataya açık olabilir."""
    host = _find_ollama_host()
    if not host:
        log("[image_gen] Ollama bulunamadı, model boşaltma adımı atlanıyor", level="warning")
        return

    # Yalnız ana model değil, yüklü HER model (tasarım planlayıcısı, gemma...) boşaltılır.
    try:
        loaded = [m.get("name") for m in requests.get(f"{host}/api/ps", timeout=3).json().get("models", [])]
    except (requests.exceptions.RequestException, ValueError):
        loaded = []
    for name in set(loaded + [OLLAMA_MODEL_NAME]):
        try:
            requests.post(f"{host}/api/generate", json={"model": name, "keep_alive": 0}, timeout=10)
        except requests.exceptions.RequestException as e:
            log(f"[image_gen] Ollama unload isteği başarısız: {e}", level="warning")

    deadline = time.time() + OLLAMA_UNLOAD_WAIT_SECONDS
    while time.time() < deadline:
        try:
            r = requests.get(f"{host}/api/ps", timeout=3)
            if r.ok:
                loaded = [m.get("name") for m in r.json().get("models", [])]
                if not loaded:
                    log("[image_gen] Ollama modeli VRAM'den boşaldı")
                    return
        except requests.exceptions.RequestException:
            pass
        time.sleep(1)

    log(
        "[image_gen] Ollama modelinin boşaldığı doğrulanamadı, yine de devam ediliyor",
        level="warning",
    )


def generate(prompt: str, width: int = 512, height: int = 512, out_dir: Optional[str] = None,
             notify: bool = True) -> str:
    """VRAM yetmezse (model yeni boşalıyor / Photoshop belleği tutuyor) bekleyip bir kez yeniden dener."""
    result = _generate_once(prompt, width, height, out_dir, notify)
    if result.startswith("ERROR") and re.search(r"memory|budget|workspace capacity", result, re.I):
        time.sleep(15)
        result = _generate_once(prompt, width, height, out_dir, notify)
    return result


def _generate_once(prompt: str, width: int, height: int, out_dir: Optional[str], notify: bool) -> str:
    prompt = prompt.strip()
    if not prompt:
        return "ERROR: empty_result (boş prompt, ne çizeceğimi söyle)"

    sd_cli, models_dir = resolve_config()

    if not sd_cli or not models_dir:
        return (
            "ERROR: image_gen_config (SD_CLI_PATH / SD_MODELS_DIR ortam "
            "değişkenleri ayarlanmamış). YENİDEN DENEME."
        )

    sd_cli_dir = ntpath.dirname(sd_cli)
    sd_cli_name = ntpath.basename(sd_cli)
    wsl_cli_dir = _win_to_wsl_path(sd_cli_dir)  # cwd Linux tarafından geçerli olmalı

    output_filename = f"sentinel_{int(time.time())}.png"
    # Çıktıyı, sd-cli'nin zaten çalıştığı Windows dizinine yazdırıyoruz -
    # böylece göreli bir dosya adı vermek yeterli, ekstra path sorunu yok.

    diffusion_model = ntpath.join(models_dir, DIFFUSION_MODEL_FILENAME)
    llm_model = ntpath.join(models_dir, LLM_FILENAME)
    vae_model = ntpath.join(models_dir, VAE_FILENAME)

    vk_device_index = os.environ.get("SD_VULKAN_DEVICE_INDEX", "1")  # 1 = RTX 5060, 0 = AMD iGPU

    powershell_cmd = (
        f"$env:GGML_VK_DEVICE = '{vk_device_index}'; "
        f'& ".\\{sd_cli_name}" '
        f'--diffusion-model "{diffusion_model}" '
        f'--llm "{llm_model}" '
        f'--vae "{vae_model}" '
        f'--cfg-scale 1.0 --steps 8 --sampling-method euler '
        f'--diffusion-fa --offload-to-cpu --clip-on-cpu --vae-tiling '
        f'-W {int(width)} -H {int(height)} '
        f'-p "{prompt.replace(chr(34), chr(39))}" '
        f'-o "{output_filename}"'
    )

    _unload_ollama_model()

    env = None
    if os.name == "nt":
        # Windows'ta sd-cli doğrudan çalışır. ggml-cuda.dll cudart64_12/cublas64_12 ister; klasörde
        # yoksa CUDA sessizce yüklenmez ve üretim CPU'da ~20 dk sürer. Ollama aynı sürümü taşıyor.
        launch = [sd_cli, "--diffusion-model", diffusion_model, "--llm", llm_model, "--vae", vae_model,
                  "--cfg-scale", "1.0", "--steps", "8", "--sampling-method", "euler", "--diffusion-fa",
                  "--offload-to-cpu", "--clip-on-cpu", "--vae-tiling", "-W", str(int(width)), "-H", str(int(height)),
                  "-p", prompt, "-o", output_filename]
        budget = _vram_budget_gib()
        if budget:
            launch[1:1] = ["--max-vram", budget]   # Photoshop VRAM tutarken grafiği parçalayarak sığdırır
        env = dict(os.environ)
        cuda_dir = _cuda_runtime_dir(sd_cli_dir)
        if cuda_dir:
            env["PATH"] = cuda_dir + os.pathsep + env.get("PATH", "")
    else:
        launch = ["powershell.exe", "-NoProfile", "-Command", powershell_cmd]

    try:
        proc = subprocess.Popen(
            launch,
            env=env,
            cwd=wsl_cli_dir,  # Windows'ta sd_sources; WSL'de /mnt/c/... (Linux tarafından geçerli olmalı)
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except FileNotFoundError as e:
        return (
            f"ERROR: image_gen (dosya/klasör bulunamadı: {e.filename!r} - "
            f"SD_CLI_PATH/SD_MODELS_DIR yollarını kontrol et)"
        )
    except Exception as e:
        return f"ERROR: image_gen ({type(e).__name__}: {e}). YENİDEN DENEME."

    output_lines = []
    activity = {"last": time.time()}

    def _reader():
        for line in proc.stdout:
            output_lines.append(line)
            activity["last"] = time.time()
            log(f"[SD_CLI] {line.rstrip()}")

    reader_thread = threading.Thread(target=_reader, daemon=True)
    reader_thread.start()

    start = time.time()
    timed_out_reason = None

    while proc.poll() is None:
        time.sleep(1)
        now = time.time()
        if now - activity["last"] > STALL_TIMEOUT_SECONDS:
            timed_out_reason = (
                f"{STALL_TIMEOUT_SECONDS} saniyedir hiç yeni çıktı yok, işlem takıldı"
            )
            break
        if now - start > MAX_TOTAL_SECONDS:
            timed_out_reason = f"azami süre ({MAX_TOTAL_SECONDS}sn) aşıldı"
            break

    if timed_out_reason:
        proc.kill()
        # WSL tarafındaki wrapper (powershell.exe) öldürülse bile, onun başlattığı
        # sd-cli.exe Windows tarafında öksüz kalıp çalışmaya devam edebilir -
        # bunu isim bazlı ayrıca sonlandırıyoruz. Windows'ta sd-cli doğrudan bizim çocuğumuz, kill yeterli.
        try:
            if os.name == "nt":
                raise StopIteration
            subprocess.run(
                [
                    "powershell.exe",
                    "-NoProfile",
                    "-Command",
                    "Stop-Process -Name sd-cli -Force -ErrorAction SilentlyContinue",
                ],
                timeout=15,
            )
        except Exception:
            pass
        reader_thread.join(timeout=3)
        log(f"[image_gen] işlem sonlandırıldı: {timed_out_reason}", level="warning")
        return f"ERROR: image_gen_timeout ({timed_out_reason}). YENİDEN DENEME."

    reader_thread.join(timeout=5)
    returncode = proc.returncode
    combined_output = "".join(output_lines)

    if returncode != 0:
        detail = combined_output.strip()[-400:]
        return f"ERROR: image_gen (sd-cli çıkış kodu {returncode}: {detail})"

    windows_output_path = ntpath.join(sd_cli_dir, output_filename)
    wsl_output_path = _win_to_wsl_path(windows_output_path)

    if not os.path.exists(wsl_output_path):
        detail = combined_output.strip()[-400:]
        return (
            f"ERROR: image_gen (komut çalıştı ama çıktı dosyası bulunamadı: "
            f"{wsl_output_path} - detay: {detail})"
        )

    target_dir = out_dir or PICTURES_DIR
    os.makedirs(target_dir, exist_ok=True)
    final_path = os.path.join(target_dir, output_filename)
    shutil.copy2(wsl_output_path, final_path)

    # Windows tarafındaki geçici dosyayı temizle (sd_sources klasörü şişmesin)
    try:
        os.remove(wsl_output_path)
    except OSError:
        pass

    if not notify:
        return f"Görsel üretildi: {final_path}"
    owner_chat_id = telegram_bot.get_owner_chat_id()
    telegram_tag = "TELEGRAM_MEVCUT" if owner_chat_id is not None else "TELEGRAM_YOK"

    return f"Görsel üretildi: {final_path} ({telegram_tag})"


def send_to_telegram(path_query: str) -> str:
    path_query = path_query.strip()

    owner_chat_id = telegram_bot.get_owner_chat_id()
    if owner_chat_id is None:
        return "ERROR: telegram_no_owner (henüz kimse Telegram'a yazmadı, gönderilecek kimse yok)"

    if not os.path.isabs(path_query):
        path_query = os.path.join(PICTURES_DIR, path_query)

    if not os.path.exists(path_query):
        return f"ERROR: empty_result (dosya bulunamadı: {path_query})"

    ok = telegram_bot.send_photo(owner_chat_id, path_query)
    if not ok:
        return "ERROR: telegram bağlantı hatası (fotoğraf gönderilemedi)"

    return "Görsel Telegram'a gönderildi."