import { describe, expect, it } from "vitest";
import { transformFontSizeCss } from "./font-size-css-plugin";

describe("transformFontSizeCss", () => {
	it("重写开发态 Tailwind 像素字号、小数、响应式与标准阶梯工具类", () => {
		const input = `
@layer utilities {
  .text-xs {
    font-size: var(--text-xs);
    line-height: var(--tw-leading, var(--text-xs--line-height));
  }
  .text-3xl {
    font-size: var(--text-3xl);
  }
  .text-\\[9px\\] {
    font-size: 9px;
  }
  .text-\\[12px\\] {
    font-size: 12px;
  }
  .text-\\[12\\.5px\\] {
    font-size: 12.5px;
  }
  .text-\\[40px\\] {
    font-size: 40px;
  }
  .text-\\[0\\.8rem\\] {
    font-size: 0.8rem;
  }
  @media (width >= 40rem) {
    .sm\\:text-\\[11px\\] {
      font-size: 11px;
    }
  }
  .text-\\[\\#fff\\] {
    color: #fff;
  }
  .text-\\[var\\(--foreground\\)\\] {
    color: var(--foreground);
  }
}
`;
		const output = transformFontSizeCss(input);

		expect(output).toContain("font-size: calc(var(--text-xs) * var(--tengen-font-scale, 1));");
		expect(output).toContain("font-size: calc(var(--text-3xl) * min(var(--tengen-font-scale, 1), 1.2));");
		expect(output).toContain("font-size: clamp(8px, calc(9px * var(--tengen-font-scale, 1)), 12px);");
		expect(output).toContain("font-size: calc(12px * var(--tengen-font-scale, 1));");
		expect(output).toContain("font-size: calc(12.5px * var(--tengen-font-scale, 1));");
		expect(output).toContain("font-size: calc(40px * min(var(--tengen-font-scale, 1), 1.2));");
		expect(output).toContain("font-size: calc(0.8rem * var(--tengen-font-scale, 1));");
		expect(output).toContain("font-size: calc(11px * var(--tengen-font-scale, 1));");
		expect(output).toContain("color: #fff;");
		expect(output).toContain("color: var(--foreground);");
		// 幂等性：重复处理不会叠加嵌套 calc
		expect(transformFontSizeCss(output)).toBe(output);
	});

	it("兼容构建态 LightningCSS 压缩后的无分号和紧凑语法，且不误改无关规则", () => {
		const minified =
			"@layer utilities{.text-sm{font-size:var(--text-sm);line-height:var(--tw-leading,var(--text-sm--line-height))}.text-\\[13px\\]{font-size:13px}.md\\:text-\\[14px\\]{font-size:14px}.custom-fixed{font-size:12px}}";
		const output = transformFontSizeCss(minified);

		expect(output).toContain(".text-sm{font-size: calc(var(--text-sm) * var(--tengen-font-scale, 1));");
		expect(output).toContain(".text-\\[13px\\]{font-size: calc(13px * var(--tengen-font-scale, 1))}");
		expect(output).toContain(".md\\:text-\\[14px\\]{font-size: calc(14px * var(--tengen-font-scale, 1))}");
		// 非 Tailwind text-[Npx] 的普通自定义类保持原样
		expect(output).toContain(".custom-fixed{font-size:12px}");
	});
});
