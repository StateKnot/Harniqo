import type { RunConfigurationSummary } from '../shared/interface';

export function memorySummary({ memory_policy: mode }: RunConfigurationSummary) {
  if (mode === 'workspace') return '仅当前工作区保留笔记';
  return mode === 'disabled' ? '已关闭工作区笔记' : '沿用原版本记忆设置';
}

export function skillSummary({ skills }: RunConfigurationSummary) {
  return skills?.map(s => s.name + '@' + s.version).join('、') ?? '未加载技能';
}

export function toolSummary({ tool_policy: t }: RunConfigurationSummary) {
  if (!t) return '沿用原版本工具设置';
  return [t.read_inputs ? '可读取输入' : '禁止读取输入', t.clarify ? '可发起澄清' : '禁止发起澄清',
    t.write_output === 'approval' ? '写入产物需逐次审批' : '禁止写入产物'].join(' · ');
}

export function ConfigurationFacts({option,historical=false}: {option: RunConfigurationSummary; historical?: boolean}) {
  return <>
    <dt>{historical ? '配置模型' : '模型'}</dt><dd>{option.model}</dd>
    <dt>记忆策略</dt><dd>{memorySummary(option)}
      {!historical && option.memory_policy === 'workspace' && <div>同一工作区可按需读写，重启后保留。每份笔记上限 4 KiB。</div>}
      {!historical && option.memory_policy === 'disabled' && <div>仍可查看并续接已有对话。</div>}</dd>
    <dt>预加载技能</dt><dd>{skillSummary(option)}
      {option.skills?.map(s => <div key={s.name}><bdi>{s.name}</bdi> · SHA-256 <code>{s.sha256}</code></div>)}</dd>
    <dt>MCP 工具</dt><dd>{!option.mcp && '未挂载'}{option.mcp?.map(pin => <div key={pin.installation_id}>
      <bdi>{pin.name}</bdi> · {pin.version} · {pin.tools.join('、')}
      <div>安装 ID <code>{pin.installation_id}</code></div><div>清单 SHA-256 <code>{pin.manifest_sha256}</code></div>
    </div>)}{!historical && option.mcp && <strong>发布后，获准执行的成员可让助手直接调用上述工具。请先确认数据范围和写入权限。</strong>}</dd>
    <dt>工具与审批</dt><dd>{toolSummary(option)}</dd>
  </>;
}
