# Tanda — Cardano 上的轮转储蓄圈（ROSCA）

**世界上最古老的储蓄工具，由 Cardano 而非信任来执行。**

Tanda（轮转储蓄与信贷协会，ROSCA；在中国称「会」，在印度称 chit fund，
在加勒比称 susu）规则简单：一组人每轮固定出资，每轮由一位成员拿走全部
奖池，轮流进行直至每人各得一次。全球数十亿人以此方式储蓄，多为现金、
多靠信任——而经典的失败模式是：某位成员提前拿走奖池后停止出资，
其余成员承担损失。

Tanda 消除了信任要求。每位成员在圈子开始前锁定**按最坏违约情形定额的
抵押品**（`n × 每轮出资额`，由验证器强制执行）。某轮未出资，协议自动从
其抵押品中扣除补齐——奖池永远足额、准时支付。诚实成员在结束时取回全部
抵押品，一分不少。

## 工作原理

每个圈子一个 UTxO，由一次性铸造的 thread NFT 标识；datum 保存完整状态，
每次状态转换都校验价值守恒。

1. **创建** — 组织者固定成员名单、支付顺序、出资额、抵押品与轮次时长，
   铸造 thread NFT。
2. **加入** — 每位成员签名并锁定抵押品；全员到齐后圈子激活。
3. **出资** — 每位成员每轮恰好支付一份出资（须本人签名，防重复/伪造）。
4. **支付** — 全员出资后任何人可触发：奖池支付给本轮成员，轮次推进。
5. **违约结算** — 截止后任何人可触发：缺失出资从抵押品扣除，奖池足额支付。
6. **结束** — 最后一轮后退还全部剩余抵押品并销毁 thread NFT；
   开始前取消则全额退款。

完整规格、不变量与安全论证见 [`spec/tanda.md`](spec/tanda.md)（英文）。

## 基于 Cardano DevX 工具链构建

- 使用 [`cardano-init`](https://github.com/input-output-hk/cardano-init)
  脚手架生成（`--contracts-library --devnet yaci`）：Aiken 链上、
  MeshJS 链下、Yaci DevKit 本地开发网，通过 CIP-57 blueprint 连接。
- 组合 [**ContractsLibrary**](https://github.com/input-output-hk/contracts-library)
  的 **Settings** 协议：创建与加入会读取 Settings UTxO 作为参考输入，
  当 `pause_protocol` 为真时拒绝执行——这是针对新增风险的紧急停止，
  且永远不会困住已有成员资金，因为支付、违约结算、取消与退款
  有意不受暂停影响。

## 团队

- **sollworks**（Josesoll）— 独立开发者。来自委内瑞拉加拉加斯的 Web3
  开发者与社区策略师，构建链上智能体系统（AgentPact、Mandate），
  现于 Cardano 上构建 DeFi。

## 快速开始

```bash
just build    # 构建链上（Aiken → blueprint）与链下（MeshJS）
just test     # 验证器测试 + 链下测试 + 开发网端到端测试
```

环境要求：`just`、Aiken v1.1.24、Node.js ≥ 22、Yaci DevKit（开发网测试）。

## 路线图

- 锁定抵押品的质押收益（Cardano 脚本地址可委托质押——抵押品在保护
  圈子的同时产生收益）。
- 竞价轮次：成员竞价折扣以提前获得奖池（chit fund 拍卖变体）。
- 稳定币计价圈子（USDM/DJED），抗通胀储蓄。
- 完成凭证：完成的圈子铸造不可转让徽章，信誉成员可降低抵押要求。

英文完整说明见 [`README.md`](README.md)。
