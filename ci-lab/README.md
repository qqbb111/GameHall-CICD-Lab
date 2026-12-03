# CI/CD 实验验证

## PR 检查

本分支用于验证拉取请求会运行 Ubuntu 与 Windows 检查，但不会上传 Pages 制品或发布站点。部署条件限定为推送到 main，且两个系统检查均成功。

查看 Actions 的 pull_request 运行，确认两个 verify 任务成功，deploy-pages 为 skipped；与线上 deployment.json 对照，确认仍为 main 的版本。
