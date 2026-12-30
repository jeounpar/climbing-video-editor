# Downloads ClimbInst (CC BY-NC-SA 4.0, https://huggingface.co/datasets/ClimbVision/ClimbInst) into training/data and turns it
# (Labelme polygons, one class for holds and volumes) into the YOLO segmentation layout. Pictures are shrunk to 1600 px on the long side.
import json, sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import cv2

WORK = Path(__file__).resolve().parents[2] / "training"
SRC = WORK / "data" / "climbinst"
DST = WORK / "data" / "climbinst-yolo"
REVISION = "7a0b29a83e7db05caedcab68cbbc41bb28c29840"
SPLITS = {"train": "train", "validation": "val", "test": "test"}
LONG = 1600


def one(args):
    split, ann = args
    d = json.loads(ann.read_text(encoding="utf8"))
    img = cv2.imread(str(SRC / split / "images" / (ann.stem + ".jpg")))
    h, w = img.shape[:2]
    lines = []
    for s in d["shapes"]:
        pts = s["points"]
        if len(pts) < 3:
            continue
        lines.append("0 " + " ".join(f"{min(1, max(0, x / w)):.5f} {min(1, max(0, y / h)):.5f}" for x, y in pts))
    scale = LONG / max(h, w)
    if scale < 1:
        img = cv2.resize(img, (round(w * scale), round(h * scale)), interpolation=cv2.INTER_AREA)
    name = f"{ann.stem}".replace(" ", "_")
    cv2.imwrite(str(DST / "images" / SPLITS[split] / (name + ".jpg")), img, [cv2.IMWRITE_JPEG_QUALITY, 92])
    (DST / "labels" / SPLITS[split] / (name + ".txt")).write_text("\n".join(lines))
    return (d["imageWidth"], d["imageHeight"]) == (w, h)


if __name__ == "__main__":
    if not (SRC / "train").exists():
        from huggingface_hub import snapshot_download

        snapshot_download("ClimbVision/ClimbInst", repo_type="dataset", revision=REVISION, local_dir=str(SRC))
    jobs = []
    for split, out in SPLITS.items():
        (DST / "images" / out).mkdir(parents=True, exist_ok=True)
        (DST / "labels" / out).mkdir(parents=True, exist_ok=True)
        jobs += [(split, a) for a in sorted((SRC / split / "annotations").glob("*.json"))]
    with ProcessPoolExecutor(6) as pool:
        ok = list(pool.map(one, jobs, chunksize=8))
    print(len(ok), "pictures;", ok.count(False), "with a size that differs from the annotation")
    (DST / "data.yaml").write_text(f"path: {DST.as_posix()}\ntrain: images/train\nval: images/val\ntest: images/test\nnames:\n  0: hold\n")
