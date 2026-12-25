import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useProducts } from "./useProducts";

const select = vi.hoisted(() => vi.fn());

vi.mock("../lib/supabase", () => ({
  supabase: { from: () => ({ select }) },
}));

describe("useProducts", () => {
  beforeEach(() => {
    select.mockReset();
  });

  it("si la promesa de Supabase rechaza, sale de loading y expone error", async () => {
    select.mockRejectedValueOnce(new Error("socket closed"));

    const { result } = renderHook(() => useProducts());
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.error).toBeTruthy();
    expect(result.current.products).toEqual([]);
  });
});
