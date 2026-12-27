// 最小全局声明，便于在未安装 miniprogram-api-typings 时通过 TypeScript 编译
declare const wx: any;
declare const Page: any;
declare const App: any;
declare const getApp: any;

interface ComponentInstance<D = any> {
  data: D;
  properties: Record<string, any>;
  setData(patch: Partial<D> | Record<string, any>, callback?: () => void): void;
  triggerEvent(name: string, detail?: any, options?: any): void;
}

declare function Component<D = any, M extends Record<string, any> = any>(
  options: M & ThisType<M & ComponentInstance<D>>
): void;
