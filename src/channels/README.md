# 通知适配器

ChannelAdapter 声明名称与同步投递方法。控制面向 registerChannel 注册适配器工厂，按 HUB_OUTBOX_CHANNELS 在同一事务创建待投递消息。每轮最多重试八条，到期时间按失败次数退避。本地适配器使用持久化的 `delivery_id` 标记 `memory/inbox` 文件和 `logs/outbox.jsonl` 记录，重投复用该身份。新增通道在入口注册并更新配置，巡检判断逻辑无需改动。
