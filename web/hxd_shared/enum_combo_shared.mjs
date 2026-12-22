// HXD port of ComfyUI-EnumCombo: pure helpers (no side effects).
// Namespace-only changes; algorithms are verbatim from the original pack.
export const NODE_NAMES = new Set(["EnumSelector", "EnumSelectorAdvanced"]);
export const FALLBACK_CHOICES = ["OPTION_A", "OPTION_B"];
export const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const STRING_WIDGET_NAMES = ["enum_definition", "text", "string", "value"];
/** Litegraph's id for the input side of a subgraph boundary. */
export const SUBGRAPH_INPUT_ID = -10;

/**
 * Ids arrive as numbers from the serialised payload and as strings from the
 * runtime graph, so every comparison goes through text.
 */
export function sameId(left, right)
{
	return left != null && right != null && String(left) === String(right);
}

function stripComments(text)
{
	let result = "";
	let index = 0;
	let inBlockComment = false;
	let quoteChar = null;
	let escaped = false;

	while (index < text.length)
	{
		const char = text[index];
		const nextChar = index + 1 < text.length ? text[index + 1] : "";

		if (inBlockComment)
		{
			if (char === "*" && nextChar === "/")
			{
				inBlockComment = false;
				index += 2;
				continue;
			}

			if (char === "\n")
			{
				result += "\n";
			}

			index += 1;
			continue;
		}

		if (quoteChar !== null)
		{
			result += char;

			if (escaped)
			{
				escaped = false;
			}
			else if (char === "\\")
			{
				escaped = true;
			}
			else if (char === quoteChar)
			{
				quoteChar = null;
			}

			index += 1;
			continue;
		}

		if (char === "\"" || char === "'")
		{
			quoteChar = char;
			result += char;
			index += 1;
			continue;
		}

		if (char === "/" && nextChar === "*")
		{
			inBlockComment = true;
			index += 2;
			continue;
		}

		if (char === "/" && nextChar === "/")
		{
			while (index < text.length && text[index] !== "\n")
			{
				index += 1;
			}
			continue;
		}

		if (char === "#")
		{
			while (index < text.length && text[index] !== "\n")
			{
				index += 1;
			}
			continue;
		}

		result += char;
		index += 1;
	}

	return result;
}

function stripLineTerminator(line)
{
	let cleanedLine = line.trim();

	while (cleanedLine.endsWith(",") || cleanedLine.endsWith(";"))
	{
		cleanedLine = cleanedLine.slice(0, -1).trim();
	}

	return cleanedLine;
}

function readQuotedName(line)
{
	const quoteChar = line[0];
	let index = 1;
	let escaped = false;
	let name = "";

	while (index < line.length)
	{
		const char = line[index];

		if (escaped)
		{
			if (char === "n")
			{
				name += "\n";
			}
			else if (char === "t")
			{
				name += "\t";
			}
			else
			{
				name += char;
			}

			escaped = false;
		}
		else if (char === "\\")
		{
			escaped = true;
		}
		else if (char === quoteChar)
		{
			return {
				name,
				remainder: line.slice(index + 1).trim()
			};
		}
		else
		{
			name += char;
		}

		index += 1;
	}

	return null;
}

export function parseEnumNames(enumDefinition)
{
	const names = [];
	const seenNames = new Set();
	const lines = stripComments(enumDefinition || "").split(/\r?\n/);

	for (const rawLine of lines)
	{
		const line = stripLineTerminator(rawLine);
		let name = "";

		if (!line)
		{
			continue;
		}

		if (line[0] === "\"" || line[0] === "'")
		{
			const quoted = readQuotedName(line);
			if (!quoted || !quoted.name)
			{
				continue;
			}

			name = quoted.name;
		}
		else
		{
			name = (line.includes("=") ? line.split("=")[0] : line).trim();
			if (!IDENTIFIER_PATTERN.test(name))
			{
				continue;
			}
		}

		if (!seenNames.has(name))
		{
			names.push(name);
			seenNames.add(name);
		}
	}

	return names.length > 0 ? names : FALLBACK_CHOICES;
}

export function getNodeWidgets(node)
{
	if (!node)
	{
		return [];
	}

	try
	{
		const widgets = node.widgets;
		return Array.isArray(widgets) ? widgets : [];
	}
	catch (error)
	{
		return [];
	}
}

export function getWidget(node, name)
{
	const widgets = getNodeWidgets(node);
	return widgets.find((widget) => widget.name === name);
}

export function getEnumNodeName(target)
{
	const candidate_names = [
		target?.comfyClass,
		target?.constructor?.comfyClass,
		target?.nodeData?.name,
		target?.constructor?.nodeData?.name,
		target?.type,
		target?.constructor?.type,
		target?.title,
		target?.constructor?.title,
	];

	for (const candidate_name of candidate_names)
	{
		if (typeof candidate_name === "string" && NODE_NAMES.has(candidate_name))
		{
			return candidate_name;
		}
	}

	return null;
}

export function isEnumNode(node)
{
	return getEnumNodeName(node) !== null;
}

export function isEnumNodeType(nodeType)
{
	return getEnumNodeName(nodeType) !== null;
}

export function getRegisteredNodeTypes()
{
	const registered_node_types = globalThis?.LiteGraph?.registered_node_types;
	return registered_node_types && typeof registered_node_types === "object"
		? Object.values(registered_node_types)
		: [];
}

export function getWidgetValues(widget)
{
	const stateOptionValues = widget?._state?.options?.values;
	if (Array.isArray(stateOptionValues))
	{
		return stateOptionValues;
	}

	if (Array.isArray(widget?.hxdEnumValues))
	{
		return widget.hxdEnumValues;
	}

	if (Array.isArray(widget?.values))
	{
		return widget.values;
	}

	const optionValues = widget?.options?.values;
	return Array.isArray(optionValues) ? optionValues : [];
}

export function cloneValues(values)
{
	return Array.isArray(values) ? values.slice() : [];
}

export function setWidgetOptionValues(widget, nextOptionValues)
{
	if (!widget)
	{
		return false;
	}

	// Bootstrap a plain options bag for legacy widgets. A promoted subgraph
	// widget exposes a getter-only `options` backed by the widget value store,
	// so the assignment fails by design and the store object is mutated in
	// place by the loop below.
	let widgetOptions = null;
	try
	{
		widgetOptions = widget.options;
	}
	catch (error)
	{
		widgetOptions = null;
	}

	if (!widgetOptions || typeof widgetOptions !== "object")
	{
		widgetOptions = {};
		try
		{
			widget.options = widgetOptions;
		}
		catch (error)
		{
			widgetOptions = null;
		}
	}

	const optionOwners = [];
	// BaseWidget keeps Nodes 2.0 options in reactive state; update it before the legacy object so Vue observes the write.
	const state = widget._state;
	if (state && typeof state.options === "object" && state.options !== null)
	{
		optionOwners.push({ owner: state, options: state.options });
	}
	if (widgetOptions)
	{
		optionOwners.push({ owner: widget, options: widgetOptions });
	}
	if (optionOwners.length === 0)
	{
		return false;
	}

	const seenOptions = new Set();
	let updated = false;

	for (const { owner, options } of optionOwners)
	{
		if (seenOptions.has(options))
		{
			continue;
		}
		seenOptions.add(options);

		try
		{
			options.values = nextOptionValues;
			if (owner.options?.values === nextOptionValues)
			{
				updated = true;
				continue;
			}
		}
		catch (error)
		{
		}

		try
		{
			Object.defineProperty(options, "values", {
				configurable: true,
				enumerable: true,
				writable: true,
				value: nextOptionValues,
			});

			if (owner.options?.values === nextOptionValues)
			{
				updated = true;
				continue;
			}
		}
		catch (error)
		{
		}

		try
		{
			const replacementOptions = Object.assign(
				Object.create(Object.getPrototypeOf(options) || null),
				options
			);

			Object.defineProperty(replacementOptions, "values", {
				configurable: true,
				enumerable: true,
				writable: true,
				value: nextOptionValues,
			});

			owner.options = replacementOptions;
			updated = owner.options?.values === nextOptionValues || updated;
		}
		catch (error)
		{
		}
	}

	return updated;
}

export function getGraphLink(graph, linkId)
{
	if (linkId == null || !graph)
	{
		return null;
	}

	if (typeof graph.getLink === "function")
	{
		return graph.getLink(linkId) || null;
	}

	const internalLinks = graph._links;
	if (internalLinks instanceof Map)
	{
		return internalLinks.get(linkId) || null;
	}

	if (internalLinks && typeof internalLinks === "object")
	{
		return internalLinks[linkId] || null;
	}

	return null;
}

export function iterateGraphLinks(graph)
{
	if (!graph)
	{
		return [];
	}

	const links = [];
	const seen = new Set();

	for (const collection of [graph.links, graph._links])
	{
		if (!collection)
		{
			continue;
		}

		const values = typeof collection.values === "function"
			? Array.from(collection.values())
			: Object.values(collection);

		for (const link of values)
		{
			if (!link || seen.has(link))
			{
				continue;
			}

			seen.add(link);
			links.push(link);
		}
	}

	return links;
}

/**
 * The live link feeding an input slot. Falls back to scanning the graph when
 * the deprecated per-input `link` field is absent or stale, which happens for
 * nodes reconfigured inside a subgraph definition.
 */
export function getInputLink(node, input)
{
	if (!node || !input)
	{
		return null;
	}

	const direct = getGraphLink(node.graph, input.link);
	if (direct)
	{
		return direct;
	}

	const inputs = Array.isArray(node.inputs) ? node.inputs : [];
	const inputIndex = inputs.indexOf(input);
	if (inputIndex < 0)
	{
		return null;
	}

	for (const link of iterateGraphLinks(node.graph))
	{
		if (link.target_id === node.id && link.target_slot === inputIndex)
		{
			return link;
		}
	}

	return null;
}

/**
 * Where a host subgraph input forwards to inside the subgraph. Derived from the
 * definition's boundary links (`origin_id === SUBGRAPH_INPUT_ID`), matching the
 * shape used at serialisation time, so this needs no app-internal imports.
 */
export function getSubgraphInputTarget(subgraph, inputIndex)
{
	for (const link of iterateGraphLinks(subgraph))
	{
		if (sameId(link?.origin_id, SUBGRAPH_INPUT_ID) && sameId(link?.origin_slot, inputIndex))
		{
			return { nodeId: link.target_id, slot: link.target_slot };
		}
	}

	return null;
}

export function getSourceNodeForInput(node, inputName)
{
	const input = node.inputs?.find((item) => item.name === inputName);
	const link = getInputLink(node, input);

	if (!link)
	{
		return null;
	}

	return node.graph?.getNodeById?.(link.origin_id) || null;
}
