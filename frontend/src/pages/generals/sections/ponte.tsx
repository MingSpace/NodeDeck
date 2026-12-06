import { Input } from "@/components/ui/input";
import { LabeledField } from "@/components/config-fields";
import type { GeneralPresetData } from "../types";

interface Props {
  data: GeneralPresetData;
  update: (patch: Partial<GeneralPresetData>) => void;
}

type Ponte = NonNullable<GeneralPresetData["ponte"]>;

/**
 * Surge [Ponte] 段:本机 Ponte 的 UDP 中继代理。填的是产物里的代理名 / 组名(含来源前缀,
 * 如「【中转】上海SS」);名字对不上时 generator 跳过该项并在订阅头部 WARN 注释里提示。
 */
export function PonteSection({ data, update }: Props) {
  const ponte: Ponte = data.ponte ?? {};

  const setField = (field: keyof Ponte, value: string) => {
    const next: Ponte = { ...ponte, [field]: value.trim() || undefined };
    const empty = next.server_proxy_name === undefined && next.client_proxy_name === undefined;
    update({ ponte: empty ? undefined : next });
  };

  return (
    <div className="space-y-3">
      <div className="text-xs text-muted-foreground">
        代理须支持 Full Cone 的 UDP 转发。接入方式(直接访问 / NAT 穿透 / 代理 NAT 穿透)是每台 Mac 的本机设置,不在 profile 里。
      </div>
      <LabeledField
        label="服务端中继代理"
        raw="server-proxy-name"
        hint="本机作 Ponte 服务端、接入方式勾了「代理 NAT 穿透」时,经这个代理对外提供入口。没勾的设备不受影响。"
      >
        <Input
          value={ponte.server_proxy_name ?? ""}
          onChange={(e) => setField("server_proxy_name", e.target.value)}
          placeholder="代理名,如 【中转】上海SS"
          className="text-xs"
        />
      </LabeledField>
      <LabeledField
        label="客户端中继代理"
        raw="client-proxy-name"
        hint="连别的 Ponte 设备时经这个代理去连。下发给所有设备后,所有 Ponte 连接都会绕这个代理,一般留空。"
      >
        <Input
          value={ponte.client_proxy_name ?? ""}
          onChange={(e) => setField("client_proxy_name", e.target.value)}
          placeholder="留空 = 直连"
          className="text-xs"
        />
      </LabeledField>
    </div>
  );
}
