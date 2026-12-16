"""One bounded local turn, no server, tools or chat log."""
import json
import sys
from pathlib import Path


def main():
    root = Path.home() / ".codex-desk" / "tide-qwen3-1.7b"
    config = json.loads((root / "config.json").read_bytes())
    if (root.is_symlink() or config.get("model_type") != "qwen3"
            or "model_file" in config or "auto_map" in config
            or any(root.glob("*.py")) or any(p.is_symlink() for p in root.iterdir())):
        raise ValueError("model")
    request = json.loads(sys.stdin.buffer.read(16384))
    from mlx_lm import generate, load
    from mlx_lm.sample_utils import make_sampler

    model, tokenizer = load(
        str(root), tokenizer_config={"trust_remote_code": False, "local_files_only": True}
    )
    prompt = tokenizer.apply_chat_template(
        request["messages"], tokenize=False, add_generation_prompt=True, enable_thinking=False
    )
    # The pinned MLX template predates the enable_thinking argument.
    if prompt.endswith("<|im_start|>assistant\n"):
        prompt += "<think>\n\n</think>\n\n"
    tokens = tokenizer.encode(prompt, add_special_tokens=False)
    if len(tokens) > 3200:
        raise ValueError("input")
    answer = generate(
        model, tokenizer, prompt=tokens, verbose=False,
        max_tokens=min(150, request["limit"]),
        sampler=make_sampler(temp=0.62, top_p=0.86, top_k=20),
    )
    if "<think>" in answer or "</think>" in answer:
        raise ValueError("unexpected format")
    print(json.dumps({"text": answer.strip()}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
