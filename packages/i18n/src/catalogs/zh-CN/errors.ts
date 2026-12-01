import { defineTranslation } from '../../message';
import { enErrors } from '../en/errors';

export const zhCNErrors = defineTranslation(enErrors, {
  'errors.fallback.generic': '操作未能完成，请重试。',
  'errors.fallback.invalidInput': '部分输入内容无效，请检查后重试。',
  'errors.fallback.notFound': '未找到目标对象，可能已被删除或移除。',
  'errors.fallback.permission': '当前没有执行此操作的权限。',
  'errors.fallback.network': '网络请求失败，请检查网络连接后重试。',
  'errors.fallback.browser': '浏览器自动化步骤未能完成。',
  'errors.fallback.channel': '消息渠道连接遇到异常，请检查渠道配置。',
  'errors.fallback.model': '模型请求未能完成，请检查供应商与模型配置。',
  'errors.fallback.remote': '远程主机连接异常，请确认主机在线后重试。',
  'errors.fallback.storage': '本地存储读写失败，请重试或查看诊断日志。',
  'errors.fallback.conflict': '内容已在其他位置更新，请刷新后重试。',
  'errors.fallback.cancelled': '操作已取消。',
});
