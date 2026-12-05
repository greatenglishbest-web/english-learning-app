#!/bin/bash
cd "$(dirname "$0")"
OUT="models/Kokoro-82M-v1.0-ONNX/onnx/model_quantized.onnx"
DIR="models/Kokoro-82M-v1.0-ONNX/onnx"
if [ -f "$OUT" ]; then
  echo "完整模型已经存在，无需合并。"
  echo "$OUT"
  read -r -p "按回车键关闭…"
  exit 0
fi
shopt -s nullglob
parts=("$DIR"/model_quantized.onnx.part*)
if [ ${#parts[@]} -eq 0 ]; then
  echo "没有找到分卷文件。请确认已把所有压缩包解压到本文件夹。"
  read -r -p "按回车键关闭…"
  exit 1
fi
echo "正在合并 ${#parts[@]} 个分卷…"
cat "${parts[@]}" > "$OUT"
echo "合并完成：$OUT"
ls -lh "$OUT"
read -r -p "按回车键关闭…"
