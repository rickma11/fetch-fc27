#!/usr/bin/env python3
"""推送 GitHub Actions workflow 前的本地 YAML 预检。

背景（2026-11-30 事故）：给 .github/workflows/fetch-fc27.yml 加步骤时，
alert 那一行把整段文案写成 plain scalar，其中「失败 run: ${{ ... }}」的
「冒号+空格」被 YAML 当成映射分隔符 ⇒ 该文件解析失败 ⇒ GitHub 判定这个
workflow 无效（API 里 name 退化成文件路径、workflow_dispatch 不被识别 ⇒
任何 dispatch 返回 422）⇒ 连带把每小时探针和云函数 01:10 定时抓取全部打挂。

用法：
    python scripts/check_workflow_yaml.py [workflow 目录]

退出码：0=全部通过；1=存在解析失败；2=缺少 PyYAML 依赖。
"""

import io
import os
import sys

try:
    import yaml
except ImportError:
    print('[check_workflow_yaml] 缺少 PyYAML，先装一下：pip install pyyaml')
    sys.exit(2)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_DIR = os.path.join(ROOT, '.github', 'workflows')


def collect(wf_dir):
    if not os.path.isdir(wf_dir):
        print('[check_workflow_yaml] 目录不存在: ' + wf_dir)
        sys.exit(2)
    files = []
    for name in sorted(os.listdir(wf_dir)):
        if name.endswith(('.yml', '.yaml')):
            files.append(os.path.join(wf_dir, name))
    return files


def main():
    wf_dir = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_DIR
    files = collect(wf_dir)
    if not files:
        print('[check_workflow_yaml] 目录下没有 .yml/.yaml 文件: ' + wf_dir)
        sys.exit(0)

    failed = []
    no_dispatch = []
    for path in files:
        rel = os.path.relpath(path, ROOT)
        src = io.open(path, encoding='utf-8').read()
        try:
            doc = yaml.safe_load(src)
        except Exception as e:
            failed.append((rel, str(e).replace('\n', ' ')))
            continue
        # PyYAML 1.1 会把顶层键 on: 解析成布尔 True，这里只关心触发器是否存在
        triggers = doc.get('on', doc.get(True)) if isinstance(doc, dict) else None
        has_dispatch = False
        if isinstance(triggers, dict):
            has_dispatch = 'workflow_dispatch' in triggers
        elif isinstance(triggers, list):
            has_dispatch = 'workflow_dispatch' in triggers
        elif isinstance(triggers, str):
            has_dispatch = triggers == 'workflow_dispatch'
        if not has_dispatch:
            no_dispatch.append(rel)

    for rel, msg in failed:
        print('[FAIL] ' + rel + ' => ' + msg[:300])
    for rel in no_dispatch:
        print('[WARN] ' + rel + ' 没有 workflow_dispatch 触发器（探针/定时器派发它会 422）')

    total = len(files)
    if failed:
        print('[check_workflow_yaml] %d/%d 个 workflow 解析失败，禁止推送' % (len(failed), total))
        sys.exit(1)
    print('[check_workflow_yaml] %d/%d 个 workflow 解析通过' % (total, total))
    sys.exit(0)


if __name__ == '__main__':
    main()
