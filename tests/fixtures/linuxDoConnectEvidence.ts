// Connect 首页的脱敏样本，保留等级卡和账号菜单的结构与指标。
export const linuxDoConnectHtml = `<!doctype html>
<html lang="zh-CN"><head><title>LINUX DO Connect</title></head>
<body>
<div id="userMenuDropdown">
  <div class="user-menu-info">
    <div class="font-semibold text-primary text-sm">演示昵称</div><div>信任级别 3</div>
  </div>
</div>
<div class="card">
  <div class="card-header mb-1"><h2 class="card-title mb-0">信任级别 3 的要求</h2><span class="badge badge-success">已达到</span></div>
  <div class="tl3-rings">
  <div class="tl3-ring">
    <div class="tl3-ring-circle met" style="--val: 88; --max: 50"><svg class="tl3-ring-svg"></svg><span class="tl3-ring-value"><span class="tl3-ring-current">88</span><span class="tl3-ring-target">/ 50</span></span></div>
    <div class="tl3-ring-label">访问天数</div>
  </div>
  <div class="tl3-ring">
    <div class="tl3-ring-circle met" style="--val: 3984; --max: 500"><svg class="tl3-ring-svg"></svg><span class="tl3-ring-value"><span class="tl3-ring-current">3984</span><span class="tl3-ring-target">/ 500</span></span></div>
    <div class="tl3-ring-label">浏览话题</div>
  </div>
  <div class="tl3-ring">
    <div class="tl3-ring-circle met" style="--val: 29935; --max: 20000"><svg class="tl3-ring-svg"></svg><span class="tl3-ring-value"><span class="tl3-ring-current">29935</span><span class="tl3-ring-target">/ 20000</span></span></div>
    <div class="tl3-ring-label">浏览帖子</div>
  </div>
  </div>
  <div class="tl3-bar-item">
    <div class="tl3-bar-header"><span class="tl3-bar-label">回复话题</span><span class="tl3-bar-nums met">26/10</span></div>
    <div class="tl3-bar-track"><div class="tl3-bar-fill met"></div></div>
  </div>
  <div class="tl3-bar-item">
    <div class="tl3-bar-header"><span class="tl3-bar-label">点赞</span><span class="tl3-bar-nums met">44/30</span></div>
    <div class="tl3-bar-track"><div class="tl3-bar-fill met"></div></div>
  </div>
  <div class="tl3-bar-item">
    <div class="tl3-bar-header"><span class="tl3-bar-label">获赞</span><span class="tl3-bar-nums met">24/20</span></div>
    <div class="tl3-bar-track"><div class="tl3-bar-fill met"></div></div>
  </div>
  <div class="tl3-bar-item">
    <div class="tl3-bar-header"><span class="tl3-bar-label">获赞天数</span><span class="tl3-bar-nums met">10/7</span></div>
    <div class="tl3-bar-track"><div class="tl3-bar-fill met"></div></div>
  </div>
  <div class="tl3-bar-item">
    <div class="tl3-bar-header"><span class="tl3-bar-label">获赞用户</span><span class="tl3-bar-nums met">23/5</span></div>
    <div class="tl3-bar-track"><div class="tl3-bar-fill met"></div></div>
  </div>
  <div class="tl3-quota-card met">
    <div class="tl3-quota-header"><span class="tl3-quota-label">被举报帖子</span><span class="tl3-quota-nums">0 / 5</span></div>
    <div class="tl3-slots"><i class="tl3-slot"></i><i class="tl3-slot"></i><i class="tl3-slot"></i><i class="tl3-slot"></i><i class="tl3-slot"></i></div>
  </div>
  <div class="tl3-quota-card met">
    <div class="tl3-quota-header"><span class="tl3-quota-label">举报用户</span><span class="tl3-quota-nums">0 / 5</span></div>
    <div class="tl3-slots"><i class="tl3-slot"></i><i class="tl3-slot"></i><i class="tl3-slot"></i><i class="tl3-slot"></i><i class="tl3-slot"></i></div>
  </div>
  <div class="tl3-veto-item met">
    <div class="tl3-veto-inner">
      <div class="tl3-veto-face tl3-veto-front"><span class="tl3-veto-icon"></span><div class="tl3-veto-body"><div class="tl3-veto-label">被禁言</div><div class="tl3-veto-desc">过去 6 个月</div></div><span class="tl3-veto-value">0</span></div>
      <div class="tl3-veto-face tl3-veto-back"><span class="tl3-veto-icon"></span><div class="tl3-veto-body"><div class="tl3-veto-label">被禁言</div><div class="tl3-veto-desc">过去 6 个月</div></div><span class="tl3-veto-value">0</span></div>
    </div>
  </div>
  <div class="tl3-veto-item met">
    <div class="tl3-veto-inner">
      <div class="tl3-veto-face tl3-veto-front"><span class="tl3-veto-icon"></span><div class="tl3-veto-body"><div class="tl3-veto-label">被封禁</div><div class="tl3-veto-desc">过去 6 个月</div></div><span class="tl3-veto-value">0</span></div>
      <div class="tl3-veto-face tl3-veto-back"><span class="tl3-veto-icon"></span><div class="tl3-veto-body"><div class="tl3-veto-label">被封禁</div><div class="tl3-veto-desc">过去 6 个月</div></div><span class="tl3-veto-value">0</span></div>
    </div>
  </div>
</div>
</body></html>`;
