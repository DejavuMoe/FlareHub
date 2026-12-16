/** Bulk Redirects strings. Owned by the bulk redirects page. */
import type { enRedirects } from '../en/redirects';

export const zhCNRedirects = {
  br_pageDescription: "账户级规则：请求命中重定向列表中的源 URL 时，跳转到对应的目标 URL。",
  br_rules: "规则",
  br_rulesHint: "规则按此顺序执行：列表中包含请求 URL 的第一条已启用规则负责重定向。",
  br_rule: "规则",
  br_order: "顺序",
  br_list: "重定向列表",
  br_listHint: "规则会在此列表中查找每个请求的完整 URL。",
  br_enabled: "启用",
  br_toggle: "启用 {{name}}",
  br_noDescription: "无描述",
  br_unnamed: "使用 {{list}} 的规则",
  br_customExpression: "自定义表达式",
  br_listMissing: "找不到此列表",
  br_redirectCount_one: "{{n}} 个重定向",
  br_redirectCount_other: "{{n}} 个重定向",
  br_quotaRules: "规则 {{rules}} / {{max}}",
  br_full_one: "此账户的 {{count}} 条批量重定向规则名额已用完，删除一条后才能新建。",
  br_full_other: "此账户的 {{count}} 条批量重定向规则名额已用完，删除一条后才能新建。",

  br_create: "创建规则",
  br_created: "规则已创建",
  br_edit: "编辑规则",
  br_enableNow: "立即启用此规则",
  br_descriptionPlaceholder: "旧商品目录 URL",
  br_resetsExpression: "此规则原有自己的表达式（{{expression}}），改用其他列表后将使用标准表达式。",
  br_needList: "还没有重定向列表",
  br_needListHint: "规则用于启用某个重定向列表中的 URL 跳转，请先创建列表再回来。",
  br_openLists: "前往列表",

  br_none: "还没有批量重定向规则",
  br_noneHint: "规则用于启用某个列表中的重定向；在此之前，列表中的重定向不会生效。",
  br_noListsHint: "批量重定向来自重定向列表：先创建一个“源 URL → 目标 URL”的列表，再创建使用它的规则。",
  br_moveUp: "上移",
  br_moveDown: "下移",
  br_enabledToast: "已启用 {{name}}",
  br_disabledToast: "已停用 {{name}}",
  br_saveFailed: "无法保存规则",

  ls_useInBulkRedirect: "在批量重定向规则中使用",
} satisfies Record<keyof typeof enRedirects, string>;
