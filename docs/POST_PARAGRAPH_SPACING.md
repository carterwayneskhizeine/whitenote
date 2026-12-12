# 帖子段落间距与排版基准（x.com 风格）

> 目标：帖子正文的字号、行高、段落间距对齐 x.com 的阅读体验；并记录段落间距
> "详情页生效、时间线不生效" 这次 bug 的根因与防复发约定。

---

## 排版基准（x.com 实测值）

2026-12-12 用桌面 Chrome CDP 直接读 x.com 的 computed styles 得出，此后改字号/行距以此为参照：

| 项目 | x.com | WhiteNote 改前 | WhiteNote 现在 |
|---|---|---|---|
| 时间线正文 | 15px / 20px | 14px / 21px | `text-[15px] leading-5` |
| 详情页正文 | 17px / 24px | 14px | `text-[17px] leading-6` |
| 名字 / handle / 时间行 | 15px / 20px | 14px | `text-[15px] leading-5` |
| 段落间距 | 空行分隔（≈一个行高） | **0** | `p { margin-bottom: 1.25em }` |
| 头像 | 40px | 32px | GoldieAvatar `md` = `h-10 w-10` |
| 卡片水平内边距 | 16px | 16px（不变） | — |

x.com 的段落间隔本质上是一个"空行"（一个行盒 ≈ 20px），对应到 TipTap 渲染的
`<p>` 就是 `margin-bottom: 1.25em`（15px 字号下 = 18.75px，接近一个行高）。

编辑器（InputMachine 输入框）保持 18px/24px 不动：x.com 的输入框字号也大于时间线正文。

---

## 改动文件

### 阅读视图（第一轮，13 个文件）

| 文件 | 说明 |
|---|---|
| `src/components/TipTapViewer.tsx` | 核心：`.ProseMirror` 改为 `font-size/line-height: inherit` 跟随容器（原来被 prose-sm 锁死 14px）；`p { margin-bottom: 1.25em; line-height: inherit }`；`> :last-child { margin-bottom: 0 }` 去掉尾部多余空隙 |
| `src/components/MessageCard.tsx` | 时间线卡片正文与 meta 行 14px → 15px/20px |
| `src/components/CommentItem.tsx` | 评论正文/meta 15px，头像档位对齐 |
| `src/app/status/[id]/page.tsx` | 帖子详情页正文 17px/24px |
| `src/app/status/[id]/comment/[commentId]/page.tsx` | 评论详情页正文 17px/24px |
| `src/components/UserInfoWithTags.tsx` | `md` 档 name/handle/time 15px |
| `src/components/GoldieAvatar.tsx` | `md` 头像 32px → 40px |
| `src/components/QuotedMessageCard.tsx` | 引用卡片正文 15px |
| `src/components/ReplyDialog.tsx` / `RetweetDialog.tsx` | 弹窗内引用预览 15px |
| `src/app/status/[id]/reply/page.tsx` 等 3 个移动端页 | 引用预览 15px |

### 编辑器样式限定（第二轮修复，3 个文件）

| 文件 | 说明 |
|---|---|
| `src/components/InputMachine.tsx` | ProseMirror 加标记类 `tiptap-editor-inputmachine`，段落规则按类限定 |
| `src/components/SimpleTipTapEditor.tsx` | 标记类 `tiptap-editor-simple`，同上 |
| `src/components/TipTapEditor.tsx` | 标记类 `tiptap-editor-main`，同上（含 placeholder 规则） |

---

## Bug 复盘：为什么"详情页好了，时间线没好"

### 现象

第一轮改动上线后，点进帖子详情页段落间距正常（18.75px），但首页时间线上
多段落帖子的段落间距仍然是 0，前后段落挤在一起。

### 排查

用 CDP 在时间线逐卡片测量 `.ProseMirror` 内每个 `p` 的 computed `marginBottom`：
详情页是 18.75px，时间线全是 0px。同一个 TipTapViewer 组件、同一份全局 CSS，
两个页面结果不同——说明有别的样式在首页盖掉了它。

### 根因

三个编辑器组件的 `<style jsx global>` 里都写过一条**裸选择器 + `!important`** 的规则：

```css
.ProseMirror p {
  margin-top: 0 !important;
  margin-bottom: 0 !important;
}
```

`<style jsx global>` 的规则作用于**全页面**，不限于组件自己。于是：

- **首页**挂载了输入框（InputMachine）→ 这条 `!important` 作用于整页所有
  `ProseMirror`，包括每张卡片里 TipTapViewer 的段落 → 阅读视图段落间距被清零；
- **详情页**没有编辑器 → 没有这条规则 → TipTapViewer 自己的 `1.25em` 正常生效。

`!important` 使任何普通 specificity 的阅读样式都无法覆盖它，这就是第一轮
"怎么改都没反应"的原因。

### 修复

给每个编辑器的 ProseMirror 根节点（`editorProps.attributes.class`）加专属标记类，
把段落规则限定在编辑器内部，不再泄漏：

```css
/* InputMachine.tsx —— 之前是裸的 .ProseMirror p */
.tiptap-editor-inputmachine p {
  margin-top: 0 !important;
  margin-bottom: 0 !important;
}
```

编辑器自身行为不变（输入时段落仍然紧凑），阅读视图恢复 1.25em。

---

## 约定（防复发）

1. **编辑器组件的全局样式禁止写裸 `.ProseMirror` 选择器**。任何
   `<style jsx global>` 里的规则都会泄漏到同页所有 ProseMirror（包括阅读视图），
   必须用 `editorProps.attributes.class` 里的标记类限定：
   `.tiptap-editor-inputmachine …` / `.tiptap-editor-simple …` / `.tiptap-editor-main …`。
   新增编辑器组件时照此办理。
2. **阅读视图的排版只由两层控制**：外层容器（MessageCard / 详情页，给
   `text-[Npx] leading-[Npx]`）+ TipTapViewer 的 `.tipTap-viewer .ProseMirror`
   （inherit 容器、设段落间距）。不要在别处再给 `.ProseMirror p` 定 margin。
3. 编辑器内段落间距为 0 是**刻意设计**（输入时紧凑），不要"顺手统一"掉。

---

## 实测方法

改字号/间距类需求时，用桌面 Chrome（CDP 9222，带登录态）直接量线上页面，
不要靠目测截图。逐卡片测段落间距的探针：

```js
// chrome-devtools evaluate_script "$(cat /tmp/wngap.js)" --pageId <id>
() => {
  const out = [];
  document.querySelectorAll('.tipTap-viewer .ProseMirror').forEach((pm, i) => {
    const ps = [...pm.querySelectorAll(':scope > p')];
    if (ps.length < 2) return;
    const card = pm.closest('[id^="message-"], [id^="comment-"]');
    const item = {
      owner: card ? card.id : location.pathname,
      margins: ps.map(p => getComputedStyle(p).marginBottom), // 末尾应为 0px
      gaps: [],
    };
    for (let k = 0; k < ps.length - 1; k++) {
      const a = ps[k].getBoundingClientRect(), b = ps[k+1].getBoundingClientRect();
      item.gaps.push(+(b.top - a.bottom).toFixed(1)); // 纯段落间应 ≈ 18.8px
    }
    out.push(item);
  });
  return JSON.stringify(out);
}
```

判定标准：非末尾段落 `marginBottom` = 18.75px（15px 字号 × 1.25em），
相邻纯段落的视觉间距 ≈ 18.8px，详情页与时间线一致。

---

## 相关文档

- `docs/CONTENT_OVERFLOW_DETECTION_ISSUE.md` — "显示更多" 折叠检测（与正文
  `maxHeight: 20em` 相关）
- 记忆文件 `whitenote-typography-x-style.md` — 同一份基准的简版
