import { useMemo, useState } from "react";
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  closestCenter,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { AlertTriangle, GripVertical, Info, Layers, MonitorSmartphone, Pin, PinOff, RefreshCw, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { ConfirmDialog } from "@/components/confirm-dialog";

export interface NodeCandidate {
  name: string;
  type: string;
  source_provider_id?: string;
}

export interface GroupCandidate {
  id: string;
  name: string;
}

export interface ProviderRef {
  id: string;
  name: string;
}

// @business_rule: 与后端 backend/src/generators/group-refs.ts 的 GROUP_BUILTIN_POLICIES 保持同步。
const BUILTIN_POLICIES = ["DIRECT", "REJECT", "REJECT-DROP", "REJECT-NO-DROP", "REJECT-TINYGIF"] as const;
const BUILTIN_SET = new Set<string>(BUILTIN_POLICIES);
// 与后端 group-refs.ts 的 DEVICE_POLICY_RE 保持同步:Ponte 设备策略由客户端按设备名解析,原样进订阅。
const DEVICE_POLICY_RE = /^DEVICE:\S/;

interface Props {
  proxies: string[];
  onChange: (arr: string[]) => void;
  /**
   * g.nested_groups 当前值(其它策略组 **name** 数组,作为 proxy 项嵌套引用)。
   * 不同于 g.proxies(放节点+内置 policy)和 selector(动态筛选独立节点),
   * 这里的每一项展开到生成的 yaml proxies 列表里都是"另一个组的引用",
   * 客户端会显示成可点开的子选择器。
   */
  nestedGroups: string[];
  onNestedGroupsChange: (arr: string[]) => void;
  candidateNodes: NodeCandidate[];
  candidateGroups: GroupCandidate[];
  providers: ProviderRef[];
  onRefreshNodes?: () => void;
  isLoadingNodes?: boolean;
  hasAnyProvider?: boolean;
  /** 整个节点池(/api/dashboard/node-pool)的全量节点数 — 用于状态栏让用户感知 selector 筛掉了多少 */
  totalNodePoolSize: number;
  /**
   * 全量节点池的所有节点名集合,用于在「已锁定」段对每行做三态分类:
   *   - 在 candidateNodes(selector 命中)里 → 普通行
   *   - 不在 candidateNodes 但在 allPoolNodeNames → "已锁定但 selector 不命中" 灰色 hint
   *   - 完全不在节点池 + 不是内置 policy → "未知引用" 警告 (含误把组名写进 g.proxies 的情形)
   * 与 candidateNodes 是不同集合: candidateNodes 受 selector 收窄, allPoolNodeNames 是全量。
   */
  allPoolNodeNames: Set<string>;
}

// @business_rule: 四态划分用于「已锁定」段每行徽标。
// g.proxies 默认放节点名 + 内置 policy (DIRECT / REJECT*), 其它策略组的嵌套引用一般走
// g.nested_groups 数组 (UI 里下方"嵌套引用的策略组"段)。
//
// 但组名写进 g.proxies 是**合法且有时必需**的: resolveGroupMemberEntries 的入列顺序是
// proxies → nested_groups → selector, 显式 proxies 永远在最前。
// 所以当需要"组排在内置 policy 之前"时 (典型是 fallback 组要 `代理组, DIRECT` —— 代理优先、
// DIRECT 兜底), 组名只能写进 g.proxies; 挪到 nested_groups 会得到 `DIRECT, 代理组`,
// 而 fallback 取首个可用成员、DIRECT 永远可用 → 全程直连且不产生任何 warning。
// 详见 docs/cookbook.md §8.3。故已知组名单独归为 group-ref 态, 不再误报"未知引用"。
//
//   node-in: 在当前 selector 命中节点池 ∪ 内置 policy → 不显示额外徽标 (正常行/由 isSpecial 走"内置"徽标)
//   node-out: 在全量节点池里但 selector 不命中 → 灰色"selector 不命中" hint
//             (订阅里仍输出, 锁定优先于 selector; 提示用户考虑解锁或放宽 selector)
//   group-ref: 是已知策略组名 → 蓝色"策略组"标识, 属正常用法而非错误
//   unknown: 既不是节点、也不是已知组名、也不是内置 policy → 橘色"未知引用" 警告
//            (机场改名 / 节点被删 / 拼写错误)
//   device: Ponte 设备策略 `DEVICE:<设备名>` → 紫色"Ponte 设备"标识, 订阅里原样保留
type RowClassification = "node-in" | "node-out" | "group-ref" | "device" | "unknown";

export function ProxyListEditor({
  proxies: proxiesProp,
  onChange,
  nestedGroups: nestedGroupsProp,
  onNestedGroupsChange,
  candidateNodes,
  candidateGroups,
  providers,
  onRefreshNodes,
  isLoadingNodes,
  hasAnyProvider,
  totalNodePoolSize,
  allPoolNodeNames,
}: Props) {
  // @business_rule: 防御性归一化 — 上游(YAML 编辑切回可视化、被用户改成 `proxies:` 空标量等)
  // 可能传入 null。entity-visual-dialog 的 normalizeFromTemplate 是主要保护层,这里再加一道,
  // 避免后续重构万一漏了归一化也导致 .map() / new Set() 抛错白屏。
  const proxies = proxiesProp ?? [];
  const nestedGroups = nestedGroupsProp ?? [];
  const [confirmClear, setConfirmClear] = useState<"proxies" | "nested" | null>(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  // @business_rule: sortable id 必须与数组顺序无关 — 掺了下标的 id 在 arrayMove 之后会整片变化,
  // 既让 React 按 key 重挂载,也让 dnd-kit 认不出被拖的行,落位动画会退化成回弹。
  // proxies 里的节点名正常唯一(togglePin/pinAllVisible 都去重),手改 YAML 可能带进重复项,
  // 所以按出现次数补后缀兜底。
  const items = useMemo(() => {
    const seen = new Map<string, number>();
    return proxies.map((p, i) => {
      const nth = (seen.get(p) ?? 0) + 1;
      seen.set(p, nth);
      return { id: nth === 1 ? `proxy:${p}` : `proxy:${p}#${nth}`, idx: i, name: p };
    });
  }, [proxies]);

  const candidateNamesSet = useMemo(() => {
    const s = new Set<string>();
    candidateNodes.forEach((n) => s.add(n.name));
    return s;
  }, [candidateNodes]);

  // 节点优先于组名, 与后端 group-refs.ts 的 validNodeNames → activeGroupNames 判定次序一致,
  // 保证同名时 UI 徽标与订阅产物里的实际解析结果不会互相矛盾。
  const candidateGroupNamesSet = useMemo(
    () => new Set(candidateGroups.map((g) => g.name)),
    [candidateGroups],
  );

  const classifyRowName = (name: string): RowClassification => {
    if (candidateNamesSet.has(name) || BUILTIN_SET.has(name)) return "node-in";
    if (allPoolNodeNames.has(name)) return "node-out";
    if (candidateGroupNamesSet.has(name)) return "group-ref";
    if (DEVICE_POLICY_RE.test(name)) return "device";
    return "unknown";
  };

  const onDragEnd = (e: DragEndEvent) => {
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const oldIdx = items.findIndex((i) => i.id === active.id);
    const newIdx = items.findIndex((i) => i.id === over.id);
    if (oldIdx === -1 || newIdx === -1) return;
    onChange(arrayMove(proxies, oldIdx, newIdx));
  };

  // @business_rule: g.nested_groups 数组顺序敏感 — 后端 generator 按数组顺序
  // 把组名作为 proxy 项追加到当前组的 yaml proxies 列表里,顺序影响客户端 url-test/fallback
  // 的优先级。所以独立给一个 DnD 上下文,跟节点段的 proxies 互不干扰。
  const groupItemIds = useMemo(() => nestedGroups.map((g) => `group-${g}`), [nestedGroups]);
  const onGroupDragEnd = (e: DragEndEvent) => {
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const oldIdx = groupItemIds.indexOf(String(active.id));
    const newIdx = groupItemIds.indexOf(String(over.id));
    if (oldIdx === -1 || newIdx === -1) return;
    onNestedGroupsChange(arrayMove(nestedGroups, oldIdx, newIdx));
  };

  return (
    <div className="space-y-2">
      <Picker
        proxies={proxies}
        onChange={onChange}
        nestedGroups={nestedGroups}
        onNestedGroupsChange={onNestedGroupsChange}
        candidateNodes={candidateNodes}
        candidateGroups={candidateGroups}
        providers={providers}
        onRefreshNodes={onRefreshNodes}
        isLoadingNodes={isLoadingNodes}
        hasAnyProvider={hasAnyProvider}
        totalNodePoolSize={totalNodePoolSize}
      />

      {/* @user_flow: 已锁定列表分两段展示:
          (1) g.proxies 数组里的节点 / 内置 policy — DnD 调整顺序;
          (2) g.nested_groups 选中的组(嵌套引用,作为独立 proxy 项)— 独立 DnD 段
              (两个字段顺序敏感, 互不干扰)。
          每段都是「整行可拖」(整个边框可点击拖拽), 删除按钮的 pointerdown 被 stop 掉避免误触发拖拽。 */}
      <div className="flex items-center justify-between text-xs text-muted-foreground px-0.5 pt-1">
        <span>
          {/* g.proxies 里除了节点还可能有内置 policy 与策略组名,统称"显式项"更准确 */}
          已锁定 · 显式项 {proxies.length}
          {nestedGroups.length > 0 && ` + 嵌套组 ${nestedGroups.length}`}
        </span>
        <div className="flex items-center gap-3">
          {(proxies.length > 0 || nestedGroups.length > 0) && <span>整行可拖动调整顺序</span>}
          {/* @user_flow: 候选区底部的「全部解锁」按钮只对当前搜索可见的节点生效;
              当大量节点跨多个机场、被搜索框收窄时,那个按钮帮不上忙。
              这里提供一个无视过滤的「清空」入口,一键删空 g.proxies。
              弹确认防误触 — 80+ 个节点的锁定不应一键归零无确认。 */}
          {proxies.length > 0 && (
            <button
              type="button"
              onClick={() => setConfirmClear("proxies")}
              className="text-xs text-muted-foreground hover:text-destructive transition-colors"
              title="清空 g.proxies 数组(仅清空显式锁定,不影响 selector 与 nested_groups)"
            >
              清空节点
            </button>
          )}
        </div>
      </div>

      {proxies.length === 0 && nestedGroups.length === 0 ? (
        <div className="text-xs text-muted-foreground border border-dashed rounded p-3 leading-relaxed">
          当前未锁定任何节点 — selector 命中的节点会按节点池顺序自动包含在订阅里(含未来 provider 新增的同类节点)。
          只有需要固定顺序时(如 fallback / url-test 优先),才需要在上方候选区点
          <Pin className="inline h-3 w-3 mx-1 -translate-y-px" />
          锁定。
        </div>
      ) : (
        <div className="space-y-1">
          {proxies.length > 0 && (
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
              <SortableContext items={items.map((i) => i.id)} strategy={verticalListSortingStrategy}>
                <div className="space-y-1">
                  {items.map(({ id, idx, name }) => (
                    <SortableRow
                      key={id}
                      id={id}
                      name={name}
                      classification={classifyRowName(name)}
                      onRemove={() => onChange(proxies.filter((_, i) => i !== idx))}
                    />
                  ))}
                </div>
              </SortableContext>
            </DndContext>
          )}

          {nestedGroups.length > 0 && (
            <>
              <div className="flex items-center justify-between text-xs text-muted-foreground px-0.5 pt-1.5">
                <span className="italic">
                  嵌套引用的策略组 (作为单个 proxy 项, 客户端展开后可点进去再选, 顺序敏感, 可拖动):
                </span>
                <button
                  type="button"
                  onClick={() => setConfirmClear("nested")}
                  className="text-xs text-muted-foreground hover:text-destructive transition-colors not-italic shrink-0"
                  title="清空 g.nested_groups 数组(不影响 g.proxies 锁定的节点)"
                >
                  清空嵌套组
                </button>
              </div>
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onGroupDragEnd}>
                <SortableContext items={groupItemIds} strategy={verticalListSortingStrategy}>
                  <div className="space-y-1">
                    {nestedGroups.map((groupName) => {
                      // candidateGroups 是 {id, name}[],这里按 name 反查(用户期望
                      // yaml 里就是 group name)。找不到 → dangling hint。
                      const display = candidateGroups.find((g) => g.name === groupName);
                      const danglingHint = !display ? "该名字找不到对应的策略组(已删除/未启用/重命名)" : null;
                      return (
                        <SortableGroupRefRow
                          key={`group-${groupName}`}
                          id={`group-${groupName}`}
                          name={groupName}
                          danglingHint={danglingHint}
                          onRemove={() =>
                            onNestedGroupsChange(nestedGroups.filter((n) => n !== groupName))
                          }
                        />
                      );
                    })}
                  </div>
                </SortableContext>
              </DndContext>
            </>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmClear !== null}
        onOpenChange={(v) => {
          if (!v) setConfirmClear(null);
        }}
        title={
          confirmClear === "nested"
            ? `清空 ${nestedGroups.length} 个嵌套组引用?`
            : `清空 ${proxies.length} 个已锁定节点?`
        }
        description={
          confirmClear === "nested"
            ? "只移除嵌套引用,已锁定的节点不受影响。在编辑窗口点「保存」之前,这次修改都不会生效。"
            : "清空后,符合 selector 的节点仍会自动包含在订阅里。在编辑窗口点「保存」之前,这次修改都不会生效。"
        }
        confirmLabel={confirmClear === "nested" ? "清空嵌套组" : "清空节点"}
        onConfirm={() => (confirmClear === "nested" ? onNestedGroupsChange([]) : onChange([]))}
      />
    </div>
  );
}

function Picker({
  proxies,
  onChange,
  nestedGroups,
  onNestedGroupsChange,
  candidateNodes,
  candidateGroups,
  providers,
  onRefreshNodes,
  isLoadingNodes,
  hasAnyProvider,
  totalNodePoolSize,
}: {
  proxies: string[];
  onChange: (arr: string[]) => void;
  nestedGroups: string[];
  onNestedGroupsChange: (arr: string[]) => void;
  candidateNodes: NodeCandidate[];
  candidateGroups: GroupCandidate[];
  providers: ProviderRef[];
  onRefreshNodes?: () => void;
  isLoadingNodes?: boolean;
  hasAnyProvider?: boolean;
  totalNodePoolSize: number;
}) {
  const [search, setSearch] = useState("");

  const pinnedSet = useMemo(() => new Set(proxies), [proxies]);

  // @business_rule: 锁定序号 = 该节点名在 g.proxies 数组中的 index + 1。
  // 与下方「已锁定」段拖拽顺序一致,用户拖拽时序号也会随之变化(因为 proxies 数组顺序变了)。
  const pinnedIndexMap = useMemo(() => {
    const m = new Map<string, number>();
    proxies.forEach((p, i) => m.set(p, i + 1));
    return m;
  }, [proxies]);

  const providerNameMap = useMemo(() => {
    const m = new Map<string, string>();
    providers.forEach((p) => m.set(p.id, p.name));
    return m;
  }, [providers]);

  // @user_flow: 搜索同时匹配 name / type / provider id / provider name,
  // 这样按机场名搜也能命中。大小写不敏感。
  const filteredNodes = useMemo(() => {
    const f = search.trim().toLowerCase();
    if (!f) return candidateNodes;
    return candidateNodes.filter((n) => {
      if (n.name.toLowerCase().includes(f)) return true;
      if (n.type.toLowerCase().includes(f)) return true;
      const provId = n.source_provider_id ?? "";
      if (provId.toLowerCase().includes(f)) return true;
      const provName = providerNameMap.get(provId) ?? "";
      return provName.toLowerCase().includes(f);
    });
  }, [candidateNodes, search, providerNameMap]);

  const visibleNodeNames = useMemo(() => filteredNodes.map((n) => n.name), [filteredNodes]);
  const visibleSet = useMemo(() => new Set(visibleNodeNames), [visibleNodeNames]);
  const visiblePinnedCount = useMemo(() => {
    let c = 0;
    for (const n of filteredNodes) if (pinnedSet.has(n.name)) c++;
    return c;
  }, [filteredNodes, pinnedSet]);
  const visibleAutoCount = filteredNodes.length - visiblePinnedCount;

  const togglePin = (name: string) => {
    if (pinnedSet.has(name)) onChange(proxies.filter((p) => p !== name));
    else onChange([...proxies, name]);
  };

  // @business_rule: 批量操作严格限定在当前搜索过滤可见的节点,不影响内置 policy chip 的锁定状态。
  // 这样改 from_providers / regex 后,工具栏不会误删 DIRECT 之类的 fallback。
  const pinAllVisible = () => {
    const toAdd = visibleNodeNames.filter((n) => !pinnedSet.has(n));
    if (toAdd.length === 0) return;
    onChange([...proxies, ...toAdd]);
  };

  const unpinAllVisible = () => {
    if (visiblePinnedCount === 0) return;
    onChange(proxies.filter((p) => !visibleSet.has(p)));
  };

  return (
    <div className="border rounded-md bg-card">
      {/* @user_flow: 顶部固定说明 — 这是整套语义重写后的核心引导,告诉用户
          1) selector 命中节点已经自动包含在订阅里 (无需勾选/锁定)
          2) 只有需要固定 fallback / url-test 顺序时才需要锁定
          避免用户陷入"必须勾选才会生效"的旧心智模型。 */}
      <div className="flex items-start gap-2 px-2 py-1.5 border-b bg-muted/30">
        <Info className="h-3.5 w-3.5 text-muted-foreground shrink-0 mt-0.5" />
        <p className="text-xs text-muted-foreground leading-snug">
          以下节点已通过 selector{" "}
          <span className="font-medium text-foreground">自动包含</span>
          {" "}在订阅里(含未来 provider 新增的同类节点),无需操作。仅当需要
          <span className="font-medium text-foreground">固定 fallback / url-test 优先顺序</span>
          时,才点
          <Pin className="inline h-3 w-3 mx-0.5 -translate-y-px" />
          把节点锁定到下方显式列表。
        </p>
      </div>

      <div className="flex items-center gap-2 px-2 py-1.5 border-b">
        <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索节点 (name / type / 节点源)..."
          className="h-7 text-xs border-0 shadow-none focus-visible:ring-0 px-1"
        />
        {onRefreshNodes && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            onClick={onRefreshNodes}
            disabled={isLoadingNodes}
            title="刷新节点池"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isLoadingNodes ? "animate-spin" : ""}`} />
          </Button>
        )}
      </div>

      {/* @user_flow: 内置 policy 5 项常驻 chip 行,点击切换加入/移除(双向同步 g.proxies)。
          DIRECT/REJECT 这些不属于"节点池",所以仍是直接显式写入 g.proxies,锁定语义。 */}
      <div className="flex items-center gap-1.5 px-2 py-1.5 border-b flex-wrap">
        <span className="text-xs text-muted-foreground shrink-0 mr-0.5">快捷:</span>
        {BUILTIN_POLICIES.map((p) => {
          const added = pinnedSet.has(p);
          return (
            <button
              key={p}
              type="button"
              onClick={() => togglePin(p)}
              className={
                added
                  ? "px-2 py-0.5 rounded text-xs font-mono font-medium border bg-primary text-primary-foreground border-primary inline-flex items-center gap-1"
                  : "px-2 py-0.5 rounded text-xs font-mono font-medium border bg-background text-foreground hover:bg-accent border-input inline-flex items-center gap-1"
              }
              title={added ? `已锁定 ${p} (点击解锁)` : `锁定 ${p} 到显式列表`}
            >
              {added && <Pin className="h-2.5 w-2.5" strokeWidth={2.5} />}
              {p}
            </button>
          );
        })}
      </div>

      {/* @user_flow: 嵌套引用其它策略组 chip 行,跟 BUILTIN_POLICIES 同一类"非节点池的 proxy 项"。
          chip 分两半:左半点击 = 加入/移除;右半图钉 = 在「嵌套组区域」与「显式列表」之间搬。
          @business_rule: 两个落点顺序语义不同,这是图钉存在的唯一理由 ——
          resolveGroupMemberEntries 的入列顺序是 proxies → nested_groups → selector,
          nested_groups 永远排在显式 proxies 之后。所以「组排最后」用嵌套组区域即可,
          而「组必须排在 DIRECT / 已锁定节点之前」(典型:fallback 组要「代理优先、DIRECT 兜底」)
          只能把组名放进 g.proxies。两处互斥,搬过去会从另一处移除,避免同名重复项。
          @business_rule: 数据存 group **name**(不是 id),跟后端 yaml 输出直接对接;
          客户端把每个嵌套组项展示成可点开的子选择器。
          @user_flow: 当全局还没有其它 group 可选时(新装环境),整行折叠为单行 hint
          避免视觉空洞;有候选时才展开 chip 行。 */}
      {candidateGroups.length > 0 && (
        <div className="flex items-start gap-1.5 px-2 py-1.5 border-b flex-wrap">
          <span
            className="text-xs text-muted-foreground shrink-0 mr-0.5 mt-0.5"
            title="把其它策略组作为单个 proxy 项引用 — 客户端展开后可点进去再选那个组的成员。点 chip 右半的图钉可把它放进显式列表以控制顺序。"
          >
            嵌套组:
          </span>
          {candidateGroups.map((g) => {
            const inProxies = pinnedSet.has(g.name);
            const inNested = nestedGroups.includes(g.name);
            const added = inProxies || inNested;
            const chipBase = "px-2 py-0.5 text-xs font-medium border inline-flex items-center gap-1";
            const activeCls = "bg-primary text-primary-foreground border-primary";
            const idleCls = "bg-background text-foreground hover:bg-accent border-input";
            return (
              <span key={g.id} className="inline-flex shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    if (!added) {
                      onNestedGroupsChange([...nestedGroups, g.name]);
                      return;
                    }
                    if (inNested) onNestedGroupsChange(nestedGroups.filter((n) => n !== g.name));
                    if (inProxies) onChange(proxies.filter((p) => p !== g.name));
                  }}
                  className={`${chipBase} rounded-l ${added ? activeCls : idleCls}`}
                  title={
                    added
                      ? `已引用 "${g.name}" (点击移除)`
                      : `把 "${g.name}" 作为单个 proxy 项加入当前组(客户端可点开选成员)`
                  }
                >
                  {g.name}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (inProxies) {
                      // 显式列表 → 嵌套组区域
                      onChange(proxies.filter((p) => p !== g.name));
                      onNestedGroupsChange([...nestedGroups.filter((n) => n !== g.name), g.name]);
                    } else {
                      // 嵌套组区域(或未加入)→ 显式列表,追加在末尾后由用户拖拽定序
                      onNestedGroupsChange(nestedGroups.filter((n) => n !== g.name));
                      onChange([...proxies, g.name]);
                    }
                  }}
                  className={`${chipBase} rounded-r border-l-0 px-1 ${
                    inProxies ? activeCls : "bg-background text-muted-foreground hover:bg-accent border-input"
                  }`}
                  title={
                    inProxies
                      ? `"${g.name}" 当前在显式列表里,可拖拽调整顺序。点击移回嵌套组区域(会排到所有显式成员之后)`
                      : `把 "${g.name}" 放进显式列表 —— 只有这样它才能排在 DIRECT / 已锁定节点之前。fallback 组要「代理优先、DIRECT 兜底」必须这么配`
                  }
                >
                  {inProxies ? (
                    <Pin className="h-2.5 w-2.5" strokeWidth={2.5} />
                  ) : (
                    <PinOff className="h-2.5 w-2.5" />
                  )}
                </button>
              </span>
            );
          })}
        </div>
      )}

      {/* @user_flow: 状态栏三个数语义不重叠 —
          已锁定 = 当前可见(搜索框过滤后)且在 g.proxies 显式数组里的节点数
          自动包含 = 可见但未锁定 → 后端按节点池顺序追加在锁定段之后
          节点池 = /api/dashboard/node-pool 全量,让用户感知 selector 筛掉了多少。 */}
      <div className="flex items-center gap-2 px-2 py-1 border-b text-xs">
        <span className="text-muted-foreground">
          已锁定{" "}
          <span className="font-medium text-foreground tabular-nums">{visiblePinnedCount}</span>
          {" · "}自动包含{" "}
          <span className="font-medium text-foreground tabular-nums">{visibleAutoCount}</span>
          {" · "}节点池{" "}
          <span className="tabular-nums">{totalNodePoolSize}</span>
        </span>
        <div className="flex-1" />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 px-2 text-xs"
          onClick={pinAllVisible}
          disabled={visibleAutoCount === 0}
          title="把当前可见且未锁定的节点全部加入显式列表(通常仅在需要固定 fallback 顺序时才用)"
        >
          <Pin className="h-3 w-3 mr-1" />
          全部锁定
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 px-2 text-xs"
          onClick={unpinAllVisible}
          disabled={visiblePinnedCount === 0}
          title="把当前可见的已锁定节点全部解锁(仍由 selector 自动包含)"
        >
          <PinOff className="h-3 w-3 mr-1" />
          全部解锁
        </Button>
      </div>

      <div className="max-h-[280px] overflow-auto">
        {candidateNodes.length === 0 ? (
          <EmptyHint>
            {!hasAnyProvider
              ? "暂无节点源 — 请先到「节点源」页面新建一个机场订阅或「静态节点」类型的源"
              : "当前 selector 未匹配到任何节点 — 可能机场未启用 / 尚未拉到节点 / 被 from_providers·include_region·exclude_type·regex 全部过滤掉。可点右上角 ⟳ 刷新节点池"}
          </EmptyHint>
        ) : filteredNodes.length === 0 ? (
          <EmptyHint>无匹配节点</EmptyHint>
        ) : (
          <div className="divide-y">
            {filteredNodes.map((n) => {
              const sourceLabel = n.source_provider_id
                ? providerNameMap.get(n.source_provider_id) ?? n.source_provider_id
                : null;
              const pinned = pinnedSet.has(n.name);
              const pinIndex = pinnedIndexMap.get(n.name);
              return (
                <NodePickerRow
                  key={`node-${n.source_provider_id ?? "?"}-${n.name}`}
                  node={n}
                  pinned={pinned}
                  pinIndex={pinIndex}
                  sourceLabel={sourceLabel}
                  onTogglePin={() => togglePin(n.name)}
                />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function EmptyHint({ children }: { children: React.ReactNode }) {
  return <div className="px-3 py-2 text-xs text-muted-foreground italic leading-relaxed">{children}</div>;
}

function NodePickerRow({
  node,
  pinned,
  pinIndex,
  sourceLabel,
  onTogglePin,
}: {
  node: NodeCandidate;
  pinned: boolean;
  pinIndex?: number;
  sourceLabel: string | null;
  onTogglePin: () => void;
}) {
  // @user_flow: 整行 onClick 切换锁定状态;右侧 Pin/PinOff 按钮提供更明显的 affordance,
  // 点按钮时阻止冒泡避免双触发。Pinned 时左侧徽标显示 `📌 #序号`,Auto 时显示绿色"自动"徽标。
  return (
    <div
      className="flex items-center gap-2 px-2 py-1 hover:bg-muted/40 text-xs cursor-pointer select-none"
      onClick={onTogglePin}
      role="button"
      aria-label={pinned ? `解锁 ${node.name}` : `锁定 ${node.name} 到显式列表`}
    >
      {pinned ? (
        <Badge
          variant="default"
          className="text-xs px-1.5 py-0 shrink-0 gap-0.5 inline-flex items-center font-medium tabular-nums"
          title={pinIndex !== undefined ? `已锁定 — 在显式列表第 ${pinIndex} 位` : "已锁定"}
        >
          <Pin className="h-2.5 w-2.5" strokeWidth={2.5} />
          {pinIndex !== undefined ? `#${pinIndex}` : ""}
        </Badge>
      ) : (
        <Badge
          variant="success"
          className="text-xs px-1.5 py-0 shrink-0 font-medium"
          title="该节点会被 selector 自动包含在订阅里。点击可锁定它在显式列表中的位置(用于固定 fallback / url-test 优先顺序)"
        >
          自动
        </Badge>
      )}
      <Badge variant="outline" className="font-mono text-xs px-1.5 py-0 shrink-0">
        {node.type}
      </Badge>
      <div className="flex-1 min-w-0">
        <div className="font-medium truncate">{node.name}</div>
      </div>
      {sourceLabel ? (
        <Badge
          variant="outline"
          className="text-xs px-1.5 py-0 shrink-0 max-w-[180px] truncate"
          title={`来自节点源: ${sourceLabel}`}
        >
          {sourceLabel}
        </Badge>
      ) : (
        <Badge
          variant="outline"
          className="text-xs px-1.5 py-0 shrink-0 text-muted-foreground"
          title="manual 节点 / provider 已删除"
        >
          (无来源)
        </Badge>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-6 w-6 shrink-0"
        onClick={(e) => {
          e.stopPropagation();
          onTogglePin();
        }}
        title={pinned ? "解锁 (移出显式列表,仍由 selector 自动包含)" : "锁定到显式列表 (固定顺序)"}
      >
        {pinned ? (
          <PinOff className="h-3.5 w-3.5 text-muted-foreground" />
        ) : (
          <Pin className="h-3.5 w-3.5 text-muted-foreground" />
        )}
      </Button>
    </div>
  );
}

// @user_flow: 整行 (整个边框) 都是 drag handle — {...attributes} {...listeners} 直接绑在外层 div,
// 配合 PointerSensor 的 activationConstraint distance:4 — 短点击不会触发拖,只有移动 ≥4px 才进入拖拽。
// 删除按钮的 onPointerDown 阻止冒泡,避免按下按钮也开始拖拽。
const stopDragOnPointerDown = (e: React.PointerEvent) => e.stopPropagation();

function SortableGroupRefRow({
  id,
  name,
  danglingHint,
  onRemove,
}: {
  id: string;
  name: string;
  danglingHint: string | null;
  onRemove: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };
  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      className="flex items-center gap-2 border rounded-md p-1.5 bg-card cursor-grab active:cursor-grabbing touch-none select-none"
      title="拖动调整顺序"
    >
      <GripVertical className="h-4 w-4 text-muted-foreground shrink-0" />
      <Badge variant="secondary" className="text-xs uppercase shrink-0">
        组
      </Badge>
      {danglingHint && (
        <Badge
          variant="outline"
          className="text-xs text-amber-700 dark:text-amber-300 border-amber-500/50 bg-amber-500/10 gap-1 shrink-0"
          title={danglingHint}
        >
          <AlertTriangle className="h-3 w-3" />
          {danglingHint}
        </Badge>
      )}
      <span className="text-xs flex-1 min-w-0 truncate">{name}</span>
      <Button
        variant="ghost"
        size="icon"
        className="h-7 w-7 shrink-0"
        onClick={onRemove}
        onPointerDown={stopDragOnPointerDown}
          title="从 g.nested_groups 移除"
      >
        <Trash2 className="h-3.5 w-3.5 text-destructive" />
      </Button>
    </div>
  );
}

function SortableRow({
  id,
  name,
  classification,
  onRemove,
}: {
  id: string;
  name: string;
  classification: RowClassification;
  onRemove: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };
  const isSpecial = BUILTIN_SET.has(name);
  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      className="flex items-center gap-2 border rounded-md p-1.5 bg-card cursor-grab active:cursor-grabbing touch-none select-none"
      title="拖动调整顺序"
    >
      <GripVertical className="h-4 w-4 text-muted-foreground shrink-0" />
      {isSpecial && (
        <Badge variant="secondary" className="text-xs uppercase shrink-0">
          内置
        </Badge>
      )}
      {/* @user_flow: 四态 hint 一目了然(只在非 builtin 行显示):
          - node-in: 当前 selector 命中 → 不额外标 (整行就是普通锁定项)
          - node-out: 节点在池里但 selector 不命中 → 灰色"selector 不命中"
                      (订阅里仍输出, 因为锁定优先于 selector 过滤; 提示用户考虑解锁)
          - group-ref: 已知策略组名 → 蓝色"策略组", 正常用法 (排在内置 policy 之前时必须这么写)
          - unknown: 既不是节点也不是已知组名也不是 builtin → 橘色"未知引用"警告
                     (机场改名 / 节点被删 / 拼写错误) */}
      {!isSpecial && classification === "node-out" && (
        <Badge
          variant="outline"
          className="text-xs text-muted-foreground border-muted-foreground/30 bg-muted/40 gap-1 shrink-0"
          title="该节点在节点池里存在,但当前 selector 不命中(被 from_providers / include_regex / exclude_type 过滤掉)。订阅里仍会输出它,因为锁定优先于 selector;如不需要可解锁。"
        >
          <Info className="h-3 w-3" />
          selector 不命中
        </Badge>
      )}
      {!isSpecial && classification === "group-ref" && (
        <Badge
          variant="outline"
          className="text-xs text-sky-700 dark:text-sky-300 border-sky-500/50 bg-sky-500/10 gap-1 shrink-0"
          title="该名字是另一个策略组。放在这里(g.proxies)而不是下方嵌套组区域(g.nested_groups)通常是有意为之:成员入列顺序为 proxies → nested_groups → selector,只有写进 proxies 才能让这个组排在 DIRECT 等内置 policy 之前(如 fallback 组要「代理优先、DIRECT 兜底」)。不需要控制顺序时,用下方嵌套组区域语义更清晰。"
        >
          <Layers className="h-3 w-3" />
          策略组
        </Badge>
      )}
      {!isSpecial && classification === "device" && (
        <Badge
          variant="outline"
          className="text-xs text-violet-700 dark:text-violet-300 border-violet-500/50 bg-violet-500/10 gap-1 shrink-0"
          title="Surge Ponte 设备策略:经 Ponte 连到这台设备再出站。设备名由客户端按 iCloud 设备列表解析,NodeDeck 无法校验,订阅里原样保留。"
        >
          <MonitorSmartphone className="h-3 w-3" />
          Ponte 设备
        </Badge>
      )}
      {!isSpecial && classification === "unknown" && (
        <Badge
          variant="outline"
          className="text-xs text-amber-700 dark:text-amber-300 border-amber-500/50 bg-amber-500/10 gap-1 shrink-0"
          title="该引用名既不在节点池、也不是已知策略组名、也不是内置 policy,可能已失效(机场改名 / 节点被删 / 拼写错误)。"
        >
          <AlertTriangle className="h-3 w-3" />
          未知引用
        </Badge>
      )}
      <span className="text-xs flex-1 min-w-0 truncate">{name}</span>
      <Button
        variant="ghost"
        size="icon"
        className="h-7 w-7 shrink-0"
        onClick={onRemove}
        onPointerDown={stopDragOnPointerDown}
        title="从列表移除"
      >
        <Trash2 className="h-3.5 w-3.5 text-destructive" />
      </Button>
    </div>
  );
}
