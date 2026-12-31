# Exports SAM 2.1 small as one model, picture and box in, outline out: models/climber.onnx (CPU is enough)
# Weights are stored as 16-bit floats, which keeps the file under 100 MB, and turned back into 32-bit when the
# model loads: computing in 16-bit on WebGPU gives wrong outlines.
from pathlib import Path

import numpy as np
import onnx
import torch
import torch.nn.functional as F
from ultralytics import SAM
from ultralytics.nn.modules.transformer import LayerNorm2d

HERE = Path(__file__).resolve().parents[2] / "training"
SIZE = 1024  # model input, square
OUT = 512  # side of the outline that comes back


class Climber(torch.nn.Module):
    def __init__(self, model):
        super().__init__()
        self.model = model
        self.register_buffer("mean", torch.tensor([123.675, 116.28, 103.53]).view(1, 3, 1, 1))
        self.register_buffer("std", torch.tensor([58.395, 57.12, 57.375]).view(1, 3, 1, 1))

    def forward(self, image, box):
        """image: 1x3xSIZExSIZE RGB 0..1; box: 1x4 (left, top, right, bottom) in input pixels."""
        model = self.model
        backbone = model.forward_image((image * 255 - self.mean) / self.std)
        _, features, _, _ = model._prepare_backbone_features(backbone)
        features[-1] = features[-1] + model.no_mem_embed
        sizes = [(SIZE // 4, SIZE // 4), (SIZE // 8, SIZE // 8), (SIZE // 16, SIZE // 16)]
        maps = [feature.permute(1, 2, 0).view(1, -1, *size) for feature, size in zip(features, sizes)]
        labels = torch.tensor([[2, 3]], dtype=torch.int32)
        sparse, dense = model.sam_prompt_encoder(points=(box.view(1, 2, 2), labels), boxes=None, masks=None)
        masks, _, _, _ = model.sam_mask_decoder(
            image_embeddings=maps[-1],
            image_pe=model.sam_prompt_encoder.get_dense_pe(),
            sparse_prompt_embeddings=sparse,
            dense_prompt_embeddings=dense,
            multimask_output=False,
            repeat_image=False,
            high_res_features=maps[:-1],
        )
        return F.interpolate(masks, (OUT, OUT), mode="bilinear", align_corners=False)


# the exporter cannot take the channel count from the input's shape
def layer_norm(self, x):
    return F.layer_norm(x.permute(0, 2, 3, 1), (self.weight.numel(),), self.weight, self.bias, self.eps).permute(0, 3, 1, 2)


LayerNorm2d.forward = layer_norm
model = SAM(str(HERE / "sam2.1_s.pt")).model.float().eval()
assert model.directly_add_no_mem_embed
out = HERE.parent / "models" / "climber.onnx"
with torch.no_grad():
    torch.onnx.export(
        Climber(model),
        (torch.rand(1, 3, SIZE, SIZE), torch.tensor([[300.0, 200.0, 700.0, 900.0]])),
        str(out),
        input_names=["image", "box"],
        output_names=["mask"],
        opset_version=17,
        dynamo=False,
    )
import onnxslim
from onnx import TensorProto, helper, numpy_helper

slim = onnxslim.slim(str(out))
casts = []
for weight in slim.graph.initializer:
    if weight.data_type != TensorProto.FLOAT or np.prod(weight.dims) < 1024:
        continue
    name = weight.name
    weight.CopyFrom(numpy_helper.from_array(numpy_helper.to_array(weight).astype(np.float16), name + "_half"))
    casts.append(helper.make_node("Cast", [name + "_half"], [name], to=TensorProto.FLOAT))
nodes = casts + list(slim.graph.node)
del slim.graph.node[:]
slim.graph.node.extend(nodes)
onnx.save(slim, str(out))
print(out, out.stat().st_size)
