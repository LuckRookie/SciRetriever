---
name: typescript-discipline
description: SciRetriever 的 TypeScript 判断方法。写或审查 TS/TSX、设计类型和合同、处理外部数据、考虑使用 as、any 或非空断言、或给联合类型加分支时使用。
---

# TypeScript 纪律

义务写在 `HARNESS.md` §4.4。本文给出常见情形的判断方法和例子。

类型检查器能在编译期排除不可能的状态、混用的原始值和漏处理的分支。放过去当运行时数据处理的，最后都可能变成运行时故障。

## 常见情形

| 情形                           | 判断                                                                                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 几个可选字段只在某些组合下有效 | 改为带字面量标签的区分联合，每种情况只带自己的字段                                                                                        |
| 外部数据                       | 类型先是 `unknown`，在边界解析为模型；不用 `any`                                                                                          |
| 想写 `as` 或 `!`               | 先问能否校验或收窄。`as const`、有证明的边界转换、专门验证类型失败的测试可以用；其余都是未经验证的断言                                    |
| 收窄方式                       | 有标签时用标签 `switch`；按输入种类选 `in`、`typeof`、`instanceof`；自定义守卫 `isX` 必须真的检查它声称的事，名不副实的守卫比 `as` 更危险 |
| 封闭联合的分支                 | `default` 里写 `const unhandled: never = value;`，新增成员时编译器会指出遗漏                                                              |
| 开放的外部输入                 | 不用穷尽检查代替拒绝路径；未知值明确拒绝或按约定回退                                                                                      |
| 检查形状又不想拓宽字面量       | 用 `satisfies`，不用 `as`                                                                                                                 |
| 想写一个新接口类型             | 先看能否用 `Pick`、`Omit`、`Parameters`、`ReturnType`、`Awaited`、`typeof` 或合同 schema 派生                                             |
| 含义不同的同类原始值           | 文献 ID 与资产 ID 都是 `string` 时，考虑品牌类型，在创建处校验一次                                                                        |
| 参数含义相近、次序易混         | 用具名参数对象；解析器、逐帧渲染等热路径除外                                                                                              |

## 例子

多个可选字段可能形成无效组合：

```ts
// 不好：completed 为 true 时 completedAt 仍可能是 undefined
type OldStep = { completed: boolean; completedAt?: string };

// 好：每种情况只带自己的字段
type Step =
  | { status: "pending" }
  | { status: "done"; at: string }
  | { status: "failed"; reason: string };
```

穷尽检查：

```ts
function label(step: Step): string {
  switch (step.status) {
    case "pending":
      return "等待";
    case "done":
      return "完成";
    case "failed":
      return step.reason;
    default: {
      const unhandled: never = step;
      return unhandled;
    }
  }
}
```

边界解析（`Hit`、`isRecord`、`ContractError` 为示意）：

```ts
// 外部响应在边界变成模型，内部只用模型
function parseHit(raw: unknown): Hit {
  if (!isRecord(raw) || typeof raw.id !== "string")
    throw new ContractError("hit");
  return {
    id: raw.id,
    title: typeof raw.title === "string" ? raw.title : null,
  };
}
```

常量数组配合类型派生，避免同一组取值写两遍：

```ts
const SORTS = ["added", "year", "title"] as const;
type Sort = (typeof SORTS)[number];
const isSort = (value: string): value is Sort =>
  (SORTS as readonly string[]).includes(value);
```

## 检验问题

- 能否写一句注释说明“这几个字段在什么组合下才有效”？能，就说明类型太松，拆成联合。
- 两个参数是否同一种原始类型、含义却不同？考虑品牌类型。
- 这个 `any`、`as`、`!` 从哪来？追到边界，在那里校验。
- 给联合加一个成员后，编译器会不会指出该在哪里加分支？
- 这个类型是不是在重复另一个文件拥有的形状？改为派生。

---

改编自 [poteto/plugins](https://github.com/poteto/plugins) 的 pstack `typescript-best-practices` 与 `principle-type-system-discipline`，MIT 许可，见 [../NOTICE.md](../NOTICE.md)。
