'use strict';

/**
 * 应用版本与内核版本。
 *
 * 版本号只在这里出现一次，build.sh 会校验它和 manifest 一致，
 * 避免「页面显示 1.0.7、包其实是 2.0.0」这类低级错误。
 */

const APP_NAME = 'lan-proxy';
const APP_VERSION = '2.2.0';

/** 随包分发的内核（见 app/cores/cores.json）。 */
const CORE_VERSIONS = {
    xray: '26.11.9',
    frpc: '0.72.1',
};

module.exports = { APP_NAME, APP_VERSION, CORE_VERSIONS };
