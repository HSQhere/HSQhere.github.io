---
title: Linux的胆战心惊之路
slug: Linux的胆战心惊之路
date: 2026-03-23 01:17:39 +08:00
updated: 2026-11-13 10:20:00 +08:00
tags: [日记,报错,Linux,操作系统]
categories: [计算机]
cover: ./VAM关闭导致win报错.jpg
---

## 初试 Ubuntu

在一步步的关闭开始启动，和安全启动后，无法识别 ssd。又搞了半天关了 VAM（其实是 **VMD**，Intel Volume Management Device，卷管理设备）。

![ubuntu与华硕](./ubuntu与华硕.jpg)

正当我沉浸在喜悦中时现实又给我当头一棒。

![VAM关闭导致win报错](./VAM关闭导致win报错.jpg)

关闭 VMD 导致 win 报错了。🥹

![安全模式](./安全模式.jpg)

喜提小蓝屏和玉玉症。😭

经过我不懈的努力终于成功，然后有感写贴。愿世界再无小蓝屏。

PS：还要在 win 关闭安全模式，再关 VMD 才可以回到我的 Ubuntu。

<div style="opacity: 0.5;">
2026-03-23
</div>

---

## 半年后：终于搞懂了当时到底发生了什么

> 上面那段是当时的记录，只有"怎么试出来的"，没有"为什么"。2026 年 11 月又一次栽在同一个坑里，这回把它彻底挖穿了。

### 一、两个症状其实是同一个开关

VMD 本质是一个 PCI 桥。打开它，插在它下面的 NVMe 盘就从原生 PCI 总线上"消失"了，被映射成 VMD 域里的设备。于是：

| VMD 状态 | Windows | Ubuntu |
| :--- | :--- | :--- |
| **开** | ✅ 靠 `iaStorVD`（Intel RST 驱动）认盘 | ❌ 内核 `vmd.c` 不认这台机器，一块盘都看不到 |
| **关** | ❌ 启动即 `INACCESSIBLE_BOOT_DEVICE (0x7B)` | ✅ 原生 NVMe 直连，正常 |

两个系统被一个 BIOS 开关劈成互斥的两半，这就是"总有一个进不去"的真相。

### 二、0x7B 的真正原因

Windows 有个内置的 NVMe 驱动 `stornvme`。按理说关了 VMD 它就该接管，为什么反而蓝屏？

关键在于注册表里的一个隐藏值 —— `StartOverride`：

```
HKLM\SYSTEM\CurrentControlSet\Services\stornvme\StartOverride
  └─ 0 = 3        ← 强制"按需启动"，启动阶段不加载
```

这是 Windows PnP 管理器的**自动降级机制**：如果某个 boot 驱动在当前启动里找不到能绑定的设备，就把它降成按需启动，写一个 `StartOverride=3` 盖在原配置上面。

而 VMD 开着时，`stornvme` 在原生总线上确实是**一个设备都找不到**（盘全在 VMD 桥后面）。所以每次开机，PnP 都会好心地把它的 `StartOverride` 写成 3。

于是就成了死循环：

```
VMD 开着 → stornvme 找不到设备 → PnP 写入 StartOverride=3
        → 关掉 VMD → 盘出现在原生总线 → 但 stornvme 被压住不加载
        → 没有任何驱动能枚举 C: → 0x7B 💀
```

我当时以为"关了 VMD 就该自动切到 NVMe 驱动"，其实 Windows 早就把它按住了。

### 三、Ubuntu 那边为什么也不行

Linux 的 `drivers/pci/controller/vmd.c` 里，总线偏移只有三种取值：

```c
switch (BUS_RESTRICT_CFG(reg)) {
case 0: vmd->busn_start = 0;   break;
case 1: vmd->busn_start = 128; break;
case 2: vmd->busn_start = 224; break;
default:
    pci_err(dev, "Unknown Bus Offset Setting (%d)\n", ...);
    return -ENODEV;          // ← 直接放弃 probe
}
```

而 Arrow Lake-HX 的 VMD（`8086:ad0b`）会报 **Bus Offset Setting = 3**。没有 `case 3`，驱动直接 `-ENODEV`，整个 VMD 域下的设备一个都不枚举。

顺带一提，这个 ID 虽然从 6.8 就在驱动表里了，但 `case 3` 一直到 7.1 都没有。而且还有第二个坑：**ARL004 勘误**——即使补上 `case 3`，还会遇到 `nvme: I/O tag ... timeout, completion polled`，实测顺序读 1 GiB 要 121 秒（8.8 MB/s）。

所以 Ubuntu 这边**不要指望开 VMD**。唯一的解法就是关掉它，走原生 NVMe。

## 正确的做法

核心就一句话：**让 `stornvme` 恢复成开机即加载，然后在 VMD 关闭的状态下启动。**

### 第 1 步：清掉 StartOverride

管理员 PowerShell：

```powershell
# 确认当前被压住了
Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\stornvme\StartOverride'

# 删掉降级标记，并确保 Start=0（BOOT_START）
Remove-Item 'HKLM:\SYSTEM\CurrentControlSet\Services\stornvme\StartOverride' -Recurse -Force
Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\stornvme' -Name Start -Value 0 -Type DWord

# storahci 一起处理，稳妥
Remove-Item 'HKLM:\SYSTEM\CurrentControlSet\Services\storahci\StartOverride' -Recurse -Force
Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\storahci' -Name Start -Value 0 -Type DWord
```

验证（`Override` 必须是 `none`）：

```powershell
foreach ($s in 'stornvme','storahci') {
    $k = Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Services\$s"
    $o = Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Services\$s\StartOverride" -EA SilentlyContinue
    "$s  Start=$($k.Start)  Override=$(if($o){$o.'0'}else{'none'})"
}
```

### 第 2 步：直接关机 —— **不是重启！**

这是整件事最关键的一步，我当时就栽在这里。

只要 VMD 还开着让 Windows 启动一次，PnP 就会重新发现 `stornvme` 没设备可绑，**立刻把 `StartOverride=3` 写回去**。前面的操作全部白做。

所以：清完 → **关机** → 进 BIOS。中间不要让 Windows 再启动。

### 第 3 步：BIOS 里关 VMD

开机按 `F2`（华硕），`Advanced` → `VMD Setup Menu`，三项全关：

- `Enable VMD controller`
- `Map PCIe Storage under VMD`
- `Map SATA Controller under VMD`

`F10` 保存退出。

### 第 4 步：验证成功

进系统后看两处就知道成没成：

```powershell
# 1. VMD 控制器应该彻底消失
Get-PnpDevice | Where-Object { $_.FriendlyName -match 'VMD|RST' }

# 2. 盘应该挂在原生 NVMe 控制器下面
Get-PnpDevice -Class DiskDrive | ForEach-Object {
    $p = Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName 'DEVPKEY_Device_Parent'
    "$($_.FriendlyName)  →  $($p.Data)"
}
```

判断依据：

| 状态 | 父设备 |
| :--- | :--- |
| ❌ VMD 还开着 | `PCI\VEN_8086&DEV_AD0B` |
| ✅ 已走原生 | `PCI\VEN_144D&DEV_A80D` 之类，厂商自己的 ID |

## ⚠️ 安全模式是帮倒忙的

我最初的思路是"先进安全模式，让系统自己适配新驱动"——这是网上的标准教程，但在这个场景里**恰恰是毒药**。

安全模式在 VMD 仍开启时启动，只会加载 `iaStorVD`，然后把它认为"用不到"的存储驱动**批量降级**。实测一次安全模式启动后，下面 9 个驱动全被写成 `StartOverride=3`，时间戳是同一毫秒：

```
stornvme  storahci  iaStorAVC  iaStorV  nvstor
amdsata   amdxata   atapi      vsmraid
```

而且**退出安全模式后不会自动恢复**。所以"安全模式 → 关 VMD"这条路的终点必然是 0x7B。

## 顺手要做的两件事

**关掉快速启动。** 它让"关机"变成休眠，会把一份脏的内核状态带进下一次启动，在切换存储控制器这种操作里是纯粹的干扰：

```powershell
Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power' `
  -Name HiberbootEnabled -Value 0 -Type DWord
```

（只关快速启动，休眠功能本身保留。）

**先备份。** 只有三个值会被改，导出对应注册表键即可，比系统还原点快得多也精确得多：

```powershell
reg export "HKLM\SYSTEM\CurrentControlSet\Services\stornvme" stornvme.reg /y
reg export "HKLM\SYSTEM\CurrentControlSet\Services\storahci" storahci.reg /y
bcdedit /enum all > bcd-backup.txt
```

## 最后

这次彻底通了。BIOS 里 VMD 保持关闭，Windows 走原生 NVMe 驱动，Ubuntu 也不再撞 `bus offset 3` 的内核缺陷 —— **两个系统共存，不用再来回切 BIOS 了**。

回头看，当时那句"还要在 win 关闭安全模式，再关 VMD 才可以回到我的 Ubuntu"其实已经摸到了门把手，只是不知道门后面是什么。原来那个"每次都要重新折腾"的表象，背后是一个每开机一次就自我恢复的注册表值。

愿世界再无小蓝屏。

<div style="opacity: 0.5;">
2026-03-23 初稿 · 2026-11-13 补充原理
</div>
