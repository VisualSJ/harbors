# ADR-0022 本机 Unix Socket 的信任边界与网络凭据分离

- **状态** Proposed。补录已合入的 [#121](https://github.com/itharbors/harbors/pull/121)，待评审。
- **日期** 2026-12-24
- **相关文档** [运行时布局](../architecture/runtime-layout.md)、[通信协议](../protocol/wire-protocol.md)

## 背景

CLI 和受管会话需要通过本机 `daemon.sock` 调用同一用户的守护进程。要求这些调用方再读取该用户的共享令牌，会让本地命令依赖网络凭据的分发与轮换。同一系统用户下有权读取该凭据的进程仍无法靠它彼此隔离。

## 选择与代价

默认启动依赖私有目录与 Socket 的文件系统权限，连接后仍执行 `hello` 版本和能力协商。保留传输层显式配置 Token 时的校验。目录与文件条件见[运行时布局](../architecture/runtime-layout.md)，接入方式见[协议](../protocol/wire-protocol.md)。

继续要求每个本地调用方携带共享 Token 会增加凭据处理环节。将免 Token 扩展到回环 WebSocket 则会失去文件系统访问控制的前提。因此网络接入和浏览器代理仍分别验证凭据，本次决策不改变远程配对。

同一 UID 下的进程共享信任边界。受管会话标记用于核实业务来源、避免误操作，无法隔离同用户下的恶意进程。需要强隔离时应使用不同的系统用户或独立运行环境。

## 验证

核对[默认启动参数](../../server/bootstrap/internal/bootstrap.ts)、[传输层校验](../../server/transport-unix/internal/unix-transport.ts)及[安全矩阵 SEC-09](../security/verification-matrix.md)。分别验证私有目录内的正常握手、目录不可信时拒绝连接、网络凭据缺失时拒绝访问，以及受管会话操作范围。
