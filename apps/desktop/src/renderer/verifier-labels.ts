import type {DatasetSample} from '@harniqo/client/runtime';

export const verifierLabels:Record<DatasetSample['verifier'],string>={
  exact_text:'文本匹配',artifact_sha256:'产物哈希',code:'代码测试',file:'文件结构',browser:'浏览器状态',judge:'模型评审',human:'人工复核',
};
