import { contractValidator } from '@harniqo/contracts/validation';

export const contractVersion = '0.1.0';
type Component = 'desktop' | 'runner' | 'execution_agent';
type Metadata = {
  platform_id: string;
  platform_epoch: string;
  software_version: string;
  selected_contract_version: string;
  supported_contract_versions: string[];
  minimum_component_versions: Record<Component, string>;
};
const metadata = contractValidator<Metadata>('PlatformMetadata');

// Until a second protocol is implemented, only stable 0.1 patches share
// state semantics. Build metadata is provenance and never affects ordering.
function patch(version: string) {
  const match = /^0\.1\.(0|[1-9][0-9]*)(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/iu.exec(version);
  return match && version.length <= 64 && Number.isSafeInteger(Number(match[1])) ? Number(match[1]) : -1;
}

export function supportedPlatform(value: unknown): value is Metadata {
  return metadata(value) && value.selected_contract_version === contractVersion
    && value.supported_contract_versions.includes(contractVersion)
    && patch(value.software_version) >= 0;
}

export function acceptsComponent(platform: Metadata, component: Component, version: string, protocols: string[]) {
  const minimum = patch(platform.minimum_component_versions[component]);
  return minimum >= 0 && patch(version) >= minimum && protocols.includes(contractVersion);
}

type Handshake = { software_version: string; supported_contract_versions: string[] };
const components = contractValidator<{ agent: Handshake; adapter: Handshake }>('ExecutionComponents');

// The guest reports its own release and the bundled adapter over the pinned
// connector. The Runner release is never evidence for either component.
export function acceptsExecution(platform: Metadata, value: unknown) {
  return components(value)
    && acceptsComponent(platform, 'execution_agent', value.agent.software_version, value.agent.supported_contract_versions)
    && patch(value.adapter.software_version) >= 0
    && value.adapter.supported_contract_versions.includes(contractVersion);
}
