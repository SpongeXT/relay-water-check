import { definePlugin, useThread, Stack, Card, Text, Divider } from "@capy/plugin";

type ThreadModel = {
  model?: { id?: string; reasoning?: string };
  lastModelId?: string | null;
};

function ModelPane() {
  const thread = useThread();
  const info = thread as unknown as ThreadModel;
  const modelId = info.model?.id ?? info.lastModelId ?? null;
  const reasoning = info.model?.reasoning ?? null;

  return (
    <Stack gap={12}>
      <Card title="当前模型">
        <Stack gap={8}>
          <Text>{modelId ?? "未知"}</Text>
          {reasoning ? <Text tone="muted">推理强度：{reasoning}</Text> : null}
          <Divider />
          <Text tone="muted">
            这是 Capy 线程记录的声明模型。插件无法读取 Capy 的模型端点或 API Key，因此不能探测 Capy 自己托管的模型；要指纹检测中转站，请在 MCP 服务里配置该中转站的地址和密钥。
          </Text>
        </Stack>
      </Card>
    </Stack>
  );
}

export default definePlugin({
  name: "Relay Water Check",
  description: "Show the current thread's model and relay check tools.",
  permissions: { read: ["threads"] },
  slots: {
    "thread.pane": { title: "当前模型", render: ModelPane },
  },
});
