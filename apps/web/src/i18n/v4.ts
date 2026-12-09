/** Navigation, shell and layout-primitive strings for the 2026-12 redesign. */
export const enV4 = {
  nav_blueprints: "Blueprints",
  moreActions: "More actions",
  typeToConfirm: "Type {{name}} to confirm",
  showMore: "Show more",
  showLess: "Show less",
  noAccountsHint: "Add a Cloudflare credential to start managing its accounts.",
};

export const zhCNV4 = {
  nav_blueprints: "配置蓝图",
  moreActions: "更多操作",
  typeToConfirm: "输入 {{name}} 以确认",
  showMore: "展开",
  showLess: "收起",
  noAccountsHint: "添加 Cloudflare 凭据后即可管理其下的账号。",
} satisfies Record<keyof typeof enV4, string>;
