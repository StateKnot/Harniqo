# Harniqo 源码包第三方声明

Harniqo 自有代码使用 [MIT](LICENSE)。源码包包含下列上游材料，请在复制或修改时随附对应的原文和归属。完整的来源、版本、使用方式和待核范围见[依赖记录](docs/compliance/DEPENDENCIES.md)。

| 随源码提供的材料 | 归属与用途 |
| --- | --- |
| [Octop Harness 上游许可](deploy/qualification/octop/acp-upstream-LICENSE) | Copyright (c) 2026 Octop。适用于 [1.0.5 的 ACP 文本修订补丁](deploy/qualification/octop/acp-final-text.patch)中引用的上游内容，参见[来源](deploy/qualification/octop/acp-source-provenance.json)与[修改说明](deploy/qualification/octop/acp-README.md) |
| [AWS SDK for JavaScript v3](deploy/private/notices/aws-sdk.LICENSE) | Apache License 2.0 正文，供索引列明的三个 npm 依赖使用 |
| [abstract-logging](deploy/private/notices/abstract-logging.LICENSE) | James Sumners 的 MIT 声明快照 |
| [FastMCP](deploy/private/notices/fastmcp.LICENSE) 与 [tokenizers](deploy/private/notices/tokenizers.LICENSE) | 各自上游的 Apache License 2.0 正文 |

[版本与摘要索引](deploy/private/notices/index.json)列明这些补录文本的来源及适用归档。源码包保留依赖锁、构建配方和样例。安装依赖、下载上游项目、生成应用或交付镜像时，按实际包含的版本生成各自的 SBOM 和 NOTICE。桌面、容器、VM 和模型服务各有独立发布条件。请在发布前完成[分发复核](deploy/operations/isolation-drill.md)。
