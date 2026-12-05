@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set "OUT=models\Kokoro-82M-v1.0-ONNX\onnx\model_quantized.onnx"
set "DIR=models\Kokoro-82M-v1.0-ONNX\onnx"
if exist "%OUT%" (
  echo 完整模型已经存在，无需合并。
  echo %OUT%
  pause
  exit /b 0
)
if not exist "%DIR%\model_quantized.onnx.partaa" (
  echo 没有找到分卷文件 model_quantized.onnx.partaa
  echo 请确认已把所有压缩包解压到本文件夹。
  pause
  exit /b 1
)
echo 正在合并模型，请稍候...
copy /b "%DIR%\model_quantized.onnx.partaa"+"%DIR%\model_quantized.onnx.partab"+"%DIR%\model_quantized.onnx.partac"+"%DIR%\model_quantized.onnx.partad"+"%DIR%\model_quantized.onnx.partae"+"%DIR%\model_quantized.onnx.partaf" "%OUT%"
if errorlevel 1 (
  echo 合并失败。若分卷不到 6 个，请改用手动 copy /b 把实际存在的 part 文件按字母顺序接起来。
  pause
  exit /b 1
)
echo 合并完成。
pause
