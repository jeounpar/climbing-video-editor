# Exports a trained checkpoint to models/holds.onnx (CPU is enough): python export_holds.py [checkpoint]
import shutil, sys
from pathlib import Path

from ultralytics import YOLO

HERE = Path(__file__).resolve().parents[2] / "training"
source = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE / "runs" / "holds-s960" / "weights" / "best.pt"
copy = HERE / "export-tmp.pt"
shutil.copy(source, copy)  # training may be rewriting the original
out = YOLO(str(copy)).export(format="onnx", imgsz=960, opset=17, simplify=True, device="cpu")
shutil.move(out, HERE.parent / "models" / "holds.onnx")
import onnx
g = onnx.load(str(HERE.parent / "models" / "holds.onnx")).graph
print([(o.name, [d.dim_value for d in o.type.tensor_type.shape.dim]) for o in g.output])
