#!/usr/bin/env bash
set -euo pipefail

version=${1:?Usage: build-release.sh VERSION [OUTPUT_DIRECTORY]}
version=${version#v}

project_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
source "${project_root}/scripts/deploy/release-version.sh"
require_release_version "${version}"
output_directory=${2:-"${project_root}/dist/releases"}
tag="v${version}"
bundle_name="dsh-work-${tag}"
bundle="${output_directory}/${bundle_name}"
archive="${output_directory}/${bundle_name}.tar.gz"
checksum="${archive}.sha256"
server_stage=$(mktemp -d "${TMPDIR:-/tmp}/dsh-work-server-stage.XXXXXX")
output_created=false
build_complete=false

cleanup() {
  rm -rf "${server_stage}"
  if [[ "${output_created}" == true && "${build_complete}" != true ]]; then
    rm -rf "${bundle}"
    rm -f "${archive}" "${checksum}"
  fi
}
trap cleanup EXIT

release_metadata_version=$(node -e "const p=require(process.argv[1]); process.stdout.write(p.releaseVersion ?? '')" "${project_root}/server/package.json")
[[ "${release_metadata_version}" == "${version}" ]] \
  || { echo "release version ${version} does not match server/package.json releaseVersion ${release_metadata_version}" >&2; exit 1; }

mkdir -p "${output_directory}"
if [[ -e "${bundle}" || -e "${archive}" ]]; then
  echo "release output already exists: ${bundle_name}" >&2
  exit 1
fi

for forbidden_path in \
  "${project_root}/deploy/runtime.env" \
  "${project_root}/deploy/certs"; do
  if [[ -e "${forbidden_path}" ]]; then
    echo "refusing to build beside sensitive deployment material: ${forbidden_path}" >&2
    exit 1
  fi
done

cd "${project_root}"
pnpm build
pnpm --config.inject-workspace-packages=true --filter @dsh-work/server deploy --prod "${server_stage}"
[[ -d "${server_stage}/node_modules" ]] || { echo "server production dependencies were not deployed" >&2; exit 1; }

output_created=true
mkdir -p \
  "${bundle}/server" \
  "${bundle}/server/config/dsh" \
  "${bundle}/server/config/execution" \
  "${bundle}/server/config/egress-proxy" \
  "${bundle}/apps/workbench-web" \
  "${bundle}/apps/admin-web" \
  "${bundle}/scripts/deploy" \
  "${bundle}/scripts/release" \
  "${bundle}/scripts/acceptance" \
  "${bundle}/deploy/launchd" \
  "${bundle}/deploy/nginx"

cp "${project_root}/server/package.json" "${bundle}/server/package.json"
cp -R "${project_root}/server/dist" "${bundle}/server/dist"
cp -R "${project_root}/server/migrations" "${bundle}/server/migrations"
cp "${project_root}/server/config/dsh/acp-managed-credentials.cordis.yml" "${bundle}/server/config/dsh/"
cp "${project_root}/server/config/dsh/acp-managed-credentials.legacy.cordis.yml" "${bundle}/server/config/dsh/"
cp "${project_root}/server/config/dsh/dsh-work-tool-policy.js" "${bundle}/server/config/dsh/"
cp "${project_root}/server/config/dsh/runtime-lock.json" "${bundle}/server/config/dsh/"
# Execution container mode (execution isolation): the overlay template and remote subprocess plugin
# for DSH, and the artifact text extraction script run in a disposable container.
cp "${project_root}/server/config/dsh/execution-container.cordis.patch.yml" "${bundle}/server/config/dsh/"
cp "${project_root}/server/config/dsh/dsh-work-remote-subprocess.js" "${bundle}/server/config/dsh/"
cp "${project_root}/server/config/execution/extract_artifact_text.py" "${bundle}/server/config/execution/"
# 执行容器出站代理（出站白名单方案 5.2）：服务启动时只读挂载进代理容器。
cp "${project_root}/server/config/egress-proxy/egress_proxy.py" "${bundle}/server/config/egress-proxy/"
# 平台内置 Skill 随代码发布；服务启动时按 versions.lock.json 校验，缺失或不一致时不启动。
cp -R "${project_root}/server/config/builtin-skills" "${bundle}/server/config/builtin-skills"
# Agent 预置定义（功能规则 5.6）：服务启动时读取，缺失时服务不启动。
cp -R "${project_root}/server/config/agent-presets" "${bundle}/server/config/agent-presets"
cp -R "${server_stage}/node_modules" "${bundle}/server/node_modules"
cp -R "${project_root}/apps/workbench-web/dist" "${bundle}/apps/workbench-web/dist"
cp -R "${project_root}/apps/admin-web/dist" "${bundle}/apps/admin-web/dist"
# 错误记录（OB7）：源码映射不随前端发布，移到 sourcemaps/<版本>/，只供服务端还原错误堆栈。
mkdir -p "${bundle}/sourcemaps/${version}"
find "${bundle}/apps/workbench-web/dist" "${bundle}/apps/admin-web/dist" -name '*.map' -exec mv {} "${bundle}/sourcemaps/${version}/" \;

deployment_scripts=(
  backup.sh
  configure-macmini-endpoints.mjs
  init-intranet-ca.sh
  install-launchd.sh
  install-release-watcher.sh
  issue-intranet-certificate.sh
  launchd-job.sh
  preflight.sh
  release-drain.sh
  release-version.sh
  render-endpoint-compose.mjs
  render-endpoint-compose.sh
  release.sh
  audit-release.mjs
  release-wait.mjs
  restore.sh
  rollback.sh
  run-server.sh
  set-macmini-endpoints.sh
  watch-release.sh
)
for deployment_script in "${deployment_scripts[@]}"; do
  cp "${project_root}/scripts/deploy/${deployment_script}" "${bundle}/scripts/deploy/"
done
cp "${project_root}/scripts/release/release-integrity.mjs" "${bundle}/scripts/release/"
# Opt-in WeKnora sidecar candidate; deployment does not start or reconfigure it.
mkdir -p "${bundle}/scripts/knowledge/reranker"
cp "${project_root}/scripts/knowledge/reranker/server.py" "${bundle}/scripts/knowledge/reranker/"
cp "${project_root}/scripts/knowledge/reranker/guarded_server.py" "${bundle}/scripts/knowledge/reranker/"
cp "${project_root}/scripts/knowledge/daily-report.sql" "${bundle}/scripts/knowledge/"
# C 档 P2 验收脚本（2026-10-28 已通过；用法与安全步骤见脚本开头），无依赖，在 Mac mini 上直接运行。
cp "${project_root}/scripts/acceptance/c-tier-p2.mjs" "${bundle}/scripts/acceptance/"

cp "${project_root}/deploy/compose.yaml" "${bundle}/deploy/compose.yaml"
cp "${project_root}/deploy/runtime.env.example" "${bundle}/deploy/runtime.env.example"
cp "${project_root}/deploy/launchd/com.company.dsh-work.server.plist.template" "${bundle}/deploy/launchd/"
cp "${project_root}/deploy/launchd/com.company.dsh-work.release-watcher.plist.template" "${bundle}/deploy/launchd/"
cp "${project_root}/deploy/nginx/default.conf.template" "${bundle}/deploy/nginx/"
cp "${project_root}/deploy/nginx/proxy_params" "${bundle}/deploy/nginx/"

find "${bundle}/scripts/deploy" -type f -name '*.sh' -exec chmod 755 {} +
node "${project_root}/scripts/release/verify-release-bundle.mjs" "${bundle}"
commit=${GITHUB_SHA:-$(git rev-parse HEAD)}
node "${project_root}/scripts/release/write-release-manifest.mjs" "${bundle}" "${version}" "${commit}"

tar -czf "${archive}" -C "${output_directory}" "${bundle_name}"
(
  cd "${output_directory}"
  shasum -a 256 "${bundle_name}.tar.gz" > "${bundle_name}.tar.gz.sha256"
)

build_complete=true
echo "${archive}"
