# Trains the hold/volume segmentation model on ClimbInst (run prepare_climbinst.py first). Needs a GPU PyTorch: about 3 minutes
# an epoch on a Radeon RX 6800 XT with AMD's ROCm build; amp is off because that build was not tested with it.
# Restarts from the last checkpoint if the GPU driver drops out mid-run.
import sys, time
from pathlib import Path

from ultralytics import YOLO

HERE = Path(__file__).resolve().parents[2] / "training"
NAME = sys.argv[1] if len(sys.argv) > 1 else "holds-s960"
LAST = HERE / "runs" / NAME / "weights" / "last.pt"

if __name__ == "__main__":
    for attempt in range(8):
        try:
            if LAST.exists():
                YOLO(str(LAST)).train(resume=True)
            else:
                YOLO("yolo26s-seg.pt").train(
                    data=str(HERE / "data" / "climbinst-yolo" / "data.yaml"), epochs=100, patience=25, imgsz=960, batch=6, device=0,
                    workers=6, amp=False, project=str(HERE / "runs"), name=NAME, exist_ok=True, plots=True, save_period=5,
                    degrees=10, flipud=0.0, fliplr=0.5, mosaic=1.0, close_mosaic=10, hsv_h=0.01, hsv_s=0.5, hsv_v=0.4, max_det=600,
                )
            print("TRAINING FINISHED")
            break
        except Exception as error:  # noqa: BLE001
            print(f"TRAINING CRASHED (attempt {attempt}): {error!r}", flush=True)
            time.sleep(30)
