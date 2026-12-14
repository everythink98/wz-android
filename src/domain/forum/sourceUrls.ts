import { sourceCatalog } from './sourceCatalog';

export const NODESEEK_URL: string = sourceCatalog.nodeseek.baseUrl;
export const NODEIMAGE_AUTH_URL = `${NODESEEK_URL}/connect?target=NodeImage`;
export const NODEIMAGE_URL = 'https://www.nodeimage.com/';
export const YAOHUO_URL: string = sourceCatalog.yaohuo.baseUrl;
export const LINUXDO_CONNECT_HOME = 'https://connect.linux.do/';
export const LINUXDO_URL: string = sourceCatalog.linuxdo.baseUrl;

export const accountStatusUrl = {
  nodeseek: NODESEEK_URL + '/',
  linuxdo: LINUXDO_URL + '/session/current.json',
  yaohuo: YAOHUO_URL + '/wapindex.aspx?sid=-2'
} as const;
