import { performIntegratedScan } from './integrated_scanner';
import { ScanResult } from './types';

/**
 * 核心审计入口：两层架构扫描
 * 第一层：宽匹配 — 产出 resolved + unresolved
 * 第二层：由 AI 精读 unresolved 条目
 */
export async function performFullAudit(projectPath: string): Promise<ScanResult> {
  return performIntegratedScan(projectPath);
}
