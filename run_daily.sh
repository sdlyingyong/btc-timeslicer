#!/bin/bash
# 每日自动更新 btc-timeslicer 数据：拉取最新 15m K 线 -> 重写 share/data.js -> 提交并推送 GitHub Pages
# （2026-10-08 起数据不再内联在 index.html；两个入口页共用 share/data.js）
# 由 launchd (com.btctimeslicer.update.plist) 在凌晨 4 点触发。
set -u

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$REPO_DIR" || exit 1

# launchd 环境 PATH 很精简，这里补上 node / git 所在目录
export PATH="/Users/mac/.local/node/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

# ---- 网络代理（国内访问交易所 / GitHub 所需）----
# 默认用本机常见代理端口；如不同请修改，或在外面 export HTTPS_PROXY 覆盖
PROXY_URL="${HTTPS_PROXY:-http://127.0.0.1:10809}"
export HTTPS_PROXY="$PROXY_URL"
export HTTP_PROXY="$PROXY_URL"
export NODE_USE_ENV_PROXY=1
# git 走代理（仅本次调用生效，不改全局配置）
GIT_PX=(-c "http.proxy=$PROXY_URL" -c "https.proxy=$PROXY_URL")

# 数据源：okx(默认, 国内可直连) | binance(需区域合规反代, 可加 BINANCE_BASE)
export SOURCE="${SOURCE:-okx}"

LOG="$REPO_DIR/update.log"
exec >>"$LOG" 2>&1

echo "===== $(date '+%F %T') 开始每日更新 (source=$SOURCE) ====="

# 用 caffeinate 保活，避免机器在跑任务时休眠
caffeinate -i /Users/mac/.local/node/bin/node update_data.cjs
RC=$?
if [ "$RC" -ne 0 ]; then
  echo "$(date '+%F %T') node 更新失败 (rc=$RC)，中止提交"
  exit $RC
fi

# §33：ETH 分片尾部增量（历史段来自用户已有仓库 kline-timemachine，尾部同样来自 OKX）。
# 为什么必须每天跑：分片末根是构建时的快照，REST 单页 300 根只能覆盖 3.1 天 ——
# 断更超过这个窗口，图上就会在「分片末端」与「当前」之间留一条真实存在的空洞。
# 失败同样中止提交：宁可保持旧数据，也不要留下一条空洞。
caffeinate -i /Users/mac/.local/node/bin/node update_eth_data.cjs
RC=$?
if [ "$RC" -ne 0 ]; then
  echo "$(date '+%F %T') ETH 分片尾部更新失败 (rc=$RC)，中止提交"
  exit $RC
fi

# §64：PEPE 分片尾部增量（OKX PEPE-USDT-SWAP 5m，volCcy 口径）。失败同样中止。
caffeinate -i /Users/mac/.local/node/bin/node update_pepe_data.cjs
RC=$?
if [ "$RC" -ne 0 ]; then
  echo "$(date '+%F %T') PEPE 分片尾部更新失败 (rc=$RC)，中止提交"
  exit $RC
fi

if git diff --quiet share/data.js share/eth share/pepe; then
  echo "$(date '+%F %T') share/data.js 与 share/eth/、share/pepe/ 均无变化，跳过提交"
  echo "===== 结束 ====="
  exit 0
fi

# 先快进同步远端，避免本地落后导致 push 被拒（冲突则本次放弃）
BRANCH=$(git rev-parse --abbrev-ref HEAD)
if ! git "${GIT_PX[@]}" pull --ff-only "origin" "$BRANCH"; then
  echo "$(date '+%F %T') git pull 失败（可能远端有冲突改动），跳过本次提交/推送"
  exit 1
fi

# 必须把 share/eth 一起 add：只加 share/data.js 时，若当天只有 ETH 分片有新根，
# 暂存区为空 -> git commit 报 "nothing to commit"，而本脚本没有 set -e，
# 会一路走到 push 并打印"已提交并推送" —— 典型的静默失败，ETH 尾巴永远落不了盘。
git add share/data.js share/eth share/pepe

if git diff --cached --quiet; then
  echo "$(date '+%F %T') 暂存区无变化（BTC / ETH / PEPE 都没有新数据），跳过提交"
  echo "===== 结束 ====="
  exit 0
fi

if ! git commit -m "data: daily update $(date '+%F') (source=$SOURCE)"; then
  echo "$(date '+%F %T') git commit 失败，中止本次提交/推送"
  exit 1
fi

if git "${GIT_PX[@]}" push "origin" "$BRANCH"; then
  echo "$(date '+%F %T') 已提交并推送到 GitHub Pages"
else
  echo "$(date '+%F %T') git push 失败，请检查代理/凭据（本地 index.html 已更新）"
fi
echo "===== 结束 ====="
