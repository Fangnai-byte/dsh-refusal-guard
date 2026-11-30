# dsh-refusal-guard

![logo](logo.png)

违禁词在消息进入这一轮之前被换成占位符，模型读不到原词，也就不会回 refusal

## 挂点为什么是 agent/pre-step

第一版挂在 `llm/stream`，改 `options.messages`，报错：

```
Cannot assign to read only property 'messages' of object '#<Object>'
```

DSH 的消息在构造时就 `deepFreeze(structuredClone(...))` 了，请求对象和里面的消息都是冻结的，改不动，适配器拿的还是同一份

换成 `agent/pre-step`：它的返回值可以替换「进入这一步的消息」，替换后的消息落盘也是掩码版，下一轮不用再掩

历史消息不经过这个钩子，所以会话里已经存在原词的话，仍会随历史一起发出去，得开新对话

## 装法

dsh 的 `plugin` 子命令是往 profile 目录转发 pnpm，直接从仓库装就行

```bash
dsh plugin --profile <profile名> add github:Fangnai-byte/dsh-refusal-guard
```

装完还要在 profile 的 `package.json` 里把包名加进 bundles，不然插件不会挂上

```json
{
  "dsh": {
    "profile": {
      "bundles": ["dsh-refusal-guard"]
    }
  }
}
```

重启 dsh，插件随 bundle 加载

不想用 pnpm 的话，把仓库里的 `package.json`、`cordis.patch.yml`、`bundle/host.js` 拷进
`<profile>/node_modules/dsh-refusal-guard/`，目录名和包名一致，再补上 bundles 那一行

## 词表

```
~/.dsh/storages/dsh-refusal-guard/words.txt
```

一行一个词，`#` 开头是注释，改完保存即生效，不用重启——每次请求前按 mtime 重读

英文词按词边界匹配，`cat` 不会误伤 `concatenate`；中文按包含匹配

## 只做什么

- 改写 `options.messages` 里的文本块和 `options.system`
- 工具调用、图片、结构化内容原样保留
- 改写失败时放行原请求，不因为过滤把对话掐死

## 不做什么

- 不改写响应
- 不删除历史记录（DSH 的会话存储不在这层）
- 词表为空时完全不动
