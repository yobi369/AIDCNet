

test("enforces one active writer for a journal path and releases ownership on close", async (t) => {
  const { filePath } = await fixture(t);
  const first = await new FileMessageStore({ filePath }).open();
  const second = new FileMessageStore({ filePath });

  await assert.rejects(second.open(), /already locked/);
  await first.enqueue({ id: "owner-a", destination: "b", payload: { ok: true } });
  await first.close();

  await second.open();
  assert.equal(second.listPendingOutbox().length, 1);
  await second.close();
});

test("releases journal ownership when startup recovery fails", async (t) => {
  const { filePath } = await fixture(t);
  await writeFile(filePath, '{"type":"unknown"}\\n');
  await assert.rejects(new FileMessageStore({ filePath }).open(), /Unknown or malformed/);

  await writeFile(filePath, "");
  const recovered = await new FileMessageStore({ filePath }).open();
  assert.equal(recovered.listPendingOutbox().length, 0);
  await recovered.close();
});
