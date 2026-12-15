import * as THREE from "three";

export function getLegType(node, root) {
    for (let current = node; current && current !== root; current = current.parent) {
        const match = /^(?:legs[_ .-]*)?(N\d{1,2})(?:$|[_. -]|\d{3}$)/i.exec(current.name);
        if (match) return match[1].toUpperCase();
    }
    return null;
}

function findLegComponents(position) {
    const parents = new Int32Array(position.count);
    const coincident = new Map();

    function find(vertex) {
        while (parents[vertex] !== vertex) {
            parents[vertex] = parents[parents[vertex]];
            vertex = parents[vertex];
        }
        return vertex;
    }

    for (let vertex = 0; vertex < position.count; vertex++) {
        parents[vertex] = vertex;
        const key = [position.getX(vertex), position.getY(vertex), position.getZ(vertex)]
            .map(value => Math.round(value * 100000)).join(',');
        const previous = coincident.get(key);
        if (previous !== undefined) parents[vertex] = find(previous);
        else coincident.set(key, vertex);
    }

    for (let vertex = 0; vertex < position.count; vertex += 3) {
        const root = find(vertex);
        parents[find(vertex + 1)] = root;
        parents[find(vertex + 2)] = root;
    }

    const components = new Map();
    for (let vertex = 0; vertex < position.count; vertex += 3) {
        const root = find(vertex);
        if (!components.has(root)) components.set(root, []);
        components.get(root).push(vertex);
    }
    return [...components.values()];
}

function getRailBounds(points, bounds, axis, crossAxis, isN9) {
    if (!isN9) return null;
    const length = bounds.max[axis] - bounds.min[axis];
    const thickness = bounds.max[crossAxis] - bounds.min[crossAxis];
    if (length < 0.7 * 0.55 || length < thickness * 3) return null;

    const middle = (bounds.min[axis] + bounds.max[axis]) / 2;
    const footHeight = THREE.MathUtils.lerp(bounds.min.y, bounds.max.y, 0.68);
    let leftFoot = -Infinity;
    let rightFoot = Infinity;
    for (const point of points) {
        if (point.y > footHeight) continue;
        if (point[axis] < middle) leftFoot = Math.max(leftFoot, point[axis]);
        else rightFoot = Math.min(rightFoot, point[axis]);
    }

    const left = Math.max(bounds.min[axis] + length * 0.20, leftFoot);
    const right = Math.min(bounds.max[axis] - length * 0.20, rightFoot);
    return right - left > length * 0.10
        ? { left, right, center: (left + right) / 2 }
        : null;
}

function clipRailPolygon(polygon, axis, boundary, keepLower, positionOffset) {
    const clipped = [];
    const inside = value => keepLower ? value <= boundary : value >= boundary;
    for (let index = 0; index < polygon.length; index++) {
        const start = polygon[index];
        const end = polygon[(index + 1) % polygon.length];
        const startValue = start[positionOffset + axis];
        const endValue = end[positionOffset + axis];

        if (inside(startValue)) clipped.push(start);
        if ((startValue < boundary && endValue > boundary) ||
            (startValue > boundary && endValue < boundary)) {
            const fraction = (boundary - startValue) / (endValue - startValue);
            const cut = start.map((value, component) =>
                THREE.MathUtils.lerp(value, end[component], fraction)
            );
            cut[positionOffset + axis] = boundary;
            clipped.push(cut);
        }
    }
    return clipped;
}

export function prepareLegGeometry(geometry, legType) {
    const position = geometry.getAttribute('position');
    const parts = findLegComponents(position);
    const attributes = Object.entries(geometry.attributes);
    const offsets = {};
    let vertexSize = 0;
    for (const [name, attribute] of attributes) {
        offsets[name] = vertexSize;
        vertexSize += attribute.itemSize;
    }

    const output = [];
    const components = [];
    const point = new THREE.Vector3();
    const positionOffset = offsets.position;
    const uvOffset = offsets.uv;

    for (const triangles of parts) {
        const points = [];
        for (const first of triangles) {
            for (let index = first; index < first + 3; index++) {
                points.push(point.fromBufferAttribute(position, index).clone());
            }
        }

        const bounds = new THREE.Box3().setFromPoints(points);
        const size = bounds.getSize(new THREE.Vector3());
        const axis = size.x >= size.z ? 'x' : 'z';
        const crossAxis = axis === 'x' ? 'z' : 'x';
        const axisIndex = axis === 'x' ? 0 : 2;
        const rail = getRailBounds(points, bounds, axis, crossAxis, legType === 'N9');
        const center = bounds.getCenter(new THREE.Vector3());
        const start = output.length;
        const zones = [];
        const gradients = new Map();
        const uvKeys = [];

        function appendTriangle(vertices, zone) {
            const isMiddle = zone === 'middleLeft' || zone === 'middleRight';
            let gradientU = 0;
            let gradientV = 0;
            let weight = 0;
            if (isMiddle && uvOffset !== undefined) {
                const [origin, second, third] = vertices;
                const edge1 = new THREE.Vector3().fromArray(second, positionOffset)
                    .sub(new THREE.Vector3().fromArray(origin, positionOffset));
                const edge2 = new THREE.Vector3().fromArray(third, positionOffset)
                    .sub(new THREE.Vector3().fromArray(origin, positionOffset));
                const determinant = new THREE.Vector3().crossVectors(edge1, edge2).lengthSq();
                if (determinant > 1e-20) {
                    const aa = edge1.lengthSq();
                    const ab = edge1.dot(edge2);
                    const bb = edge2.lengthSq();
                    const first = (bb * edge1[axis] - ab * edge2[axis]) / determinant;
                    const secondWeight = (aa * edge2[axis] - ab * edge1[axis]) / determinant;
                    gradientU = first * (second[uvOffset] - origin[uvOffset]) +
                        secondWeight * (third[uvOffset] - origin[uvOffset]);
                    gradientV = first * (second[uvOffset + 1] - origin[uvOffset + 1]) +
                        secondWeight * (third[uvOffset + 1] - origin[uvOffset + 1]);
                    weight = Math.sqrt(determinant);
                }
            }

            for (const vertex of vertices) {
                output.push(vertex);
                zones.push(zone);
                const key = isMiddle && uvOffset !== undefined
                    ? [vertex[positionOffset], vertex[positionOffset + 1], vertex[positionOffset + 2],
                        vertex[uvOffset], vertex[uvOffset + 1]]
                        .map(value => Math.round(value * 100000)).join(',')
                    : null;
                uvKeys.push(key);
                if (key === null || !weight) continue;
                if (!gradients.has(key)) gradients.set(key, [0, 0, 0]);
                const total = gradients.get(key);
                total[0] += gradientU * weight;
                total[1] += gradientV * weight;
                total[2] += weight;
            }
        }

        for (const first of triangles) {
            const triangle = [];
            for (let index = first; index < first + 3; index++) {
                const vertex = [];
                for (const [, attribute] of attributes) {
                    for (let component = 0; component < attribute.itemSize; component++) {
                        vertex.push(attribute.getComponent(index, component));
                    }
                }
                triangle.push(vertex);
            }

            if (!rail) {
                appendTriangle(triangle, 'leftEnd');
                continue;
            }

            const railCoordinates = triangle.map(vertex => vertex[positionOffset + axisIndex]);
            if (Math.max(...railCoordinates) <= rail.left) {
                appendTriangle(triangle, 'leftEnd');
                continue;
            }
            if (Math.min(...railCoordinates) >= rail.right) {
                appendTriangle(triangle, 'rightEnd');
                continue;
            }

            const low = clipRailPolygon(triangle, axisIndex, rail.left, true, positionOffset);
            const middle = clipRailPolygon(
                clipRailPolygon(triangle, axisIndex, rail.left, false, positionOffset),
                axisIndex, rail.right, true, positionOffset
            );
            const high = clipRailPolygon(triangle, axisIndex, rail.right, false, positionOffset);
            const leftMiddle = clipRailPolygon(middle, axisIndex, rail.center, true, positionOffset);
            const rightMiddle = clipRailPolygon(middle, axisIndex, rail.center, false, positionOffset);
            for (const [zone, polygon] of [
                ['leftEnd', low],
                ['middleLeft', leftMiddle],
                ['middleRight', rightMiddle],
                ['rightEnd', high]
            ]) {
                for (let index = 1; index + 1 < polygon.length; index++) {
                    appendTriangle([polygon[0], polygon[index], polygon[index + 1]], zone);
                }
            }
        }

        const uvGradient = uvKeys.map(key => {
            const gradient = gradients.get(key);
            return gradient ? [gradient[0] / gradient[2], gradient[1] / gradient[2]] : null;
        });
        components.push({ start, zones, axis, axisIndex, crossAxis, center, bounds, rail, uvGradient });
    }

    for (const [name, attribute] of attributes) {
        const offset = offsets[name];
        const values = output.flatMap(vertex => vertex.slice(offset, offset + attribute.itemSize));
        geometry.setAttribute(name, new THREE.Float32BufferAttribute(values, attribute.itemSize));
    }

    return { geometry, components, original: output, offsets };
}

export function getBodyMountingBounds(body) {
    const position = body?.geometry?.getAttribute('position');
    if (!position) return new THREE.Box3().setFromObject(body);

    const bounds = new THREE.Box3().setFromBufferAttribute(position);
    const cut = new THREE.Box3();
    const height = bounds.min.y + Math.min(0.01, (bounds.max.y - bounds.min.y) / 2);
    const start = new THREE.Vector3();
    const end = new THREE.Vector3();

    for (let first = 0; first < position.count; first += 3) {
        for (let offset = 0; offset < 3; offset++) {
            start.fromBufferAttribute(position, first + offset);
            end.fromBufferAttribute(position, first + (offset + 1) % 3);
            if ((start.y < height) === (end.y < height)) continue;
            cut.expandByPoint(start.lerp(end, (height - start.y) / (end.y - start.y)));
        }
    }
    return cut.isEmpty() ? bounds : cut;
}

export function updateLegDimensions(legData, mountingBounds, scaleX, scaleZ) {
    const scales = { x: scaleX, z: scaleZ };
    const normal = new THREE.Vector3();
    const mountingCenter = mountingBounds.getCenter(new THREE.Vector3());
    const edgeShift = {
        min: { x: mountingBounds.min.x * (scaleX - 1), z: mountingBounds.min.z * (scaleZ - 1) },
        max: { x: mountingBounds.max.x * (scaleX - 1), z: mountingBounds.max.z * (scaleZ - 1) }
    };

    function footShift(part, axis) {
        if (part.bounds.min[axis] >= mountingCenter[axis]) return edgeShift.max[axis];
        if (part.bounds.max[axis] <= mountingCenter[axis]) return edgeShift.min[axis];
        return part.center[axis] * (scales[axis] - 1);
    }

    for (const { geometry, components, original, offsets } of legData) {
        const positions = geometry.getAttribute('position');
        const normals = geometry.getAttribute('normal');
        const uv = geometry.getAttribute('uv');
        let changedRail = false;

        for (const part of components) {
            const { rail, axis, axisIndex, crossAxis } = part;
            const crossIndex = axisIndex === 0 ? 2 : 0;
            const crossShift = footShift(part, crossAxis);
            let leftShift = rail ? edgeShift.min[axis] : footShift(part, axis);
            let rightShift = rail ? edgeShift.max[axis] : leftShift;
            let middleScale = 1;

            if (rail) {
                const span = rail.right - rail.left;
                if (span + rightShift - leftShift < span * 0.05) {
                    const average = (leftShift + rightShift) / 2;
                    leftShift = average + span * 0.475;
                    rightShift = average - span * 0.475;
                }
                middleScale = 1 + (rightShift - leftShift) / span;
                changedRail = true;
            }

            for (const [offset, zone] of part.zones.entries()) {
                const index = part.start + offset;
                const base = original[index];
                const coordinate = base[offsets.position + axisIndex];
                const point = base.slice(offsets.position, offsets.position + 3);
                const isMiddle = zone === 'middleLeft' || zone === 'middleRight';
                let shift = leftShift;
                if (isMiddle) {
                    const fraction = THREE.MathUtils.clamp((coordinate - rail.left) / (rail.right - rail.left), 0, 1);
                    shift = THREE.MathUtils.lerp(leftShift, rightShift, fraction);
                } else if (zone === 'rightEnd') {
                    shift = rightShift;
                }
                point[axisIndex] += shift;
                point[crossIndex] += crossShift;
                positions.setXYZ(index, ...point);

                if (rail && normals) {
                    normal.fromArray(base, offsets.normal);
                    if (isMiddle) normal[axis] /= middleScale;
                    normal.normalize();
                    normals.setXYZ(index, normal.x, normal.y, normal.z);
                }

                if (rail && uv) {
                    const gradient = part.uvGradient[offset];
                    const uvAnchor = zone === 'middleRight' ? rightShift : leftShift;
                    const correction = isMiddle ? shift - uvAnchor : 0;
                    uv.setXY(index,
                        base[offsets.uv] + (gradient ? gradient[0] * correction : 0),
                        base[offsets.uv + 1] + (gradient ? gradient[1] * correction : 0)
                    );
                }
            }
        }

        positions.needsUpdate = true;
        if (changedRail && normals) normals.needsUpdate = true;
        if (changedRail && uv) uv.needsUpdate = true;
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
    }
}

export function preparePiping(geometry) {
    const position = geometry.getAttribute('position');
    const bounds = new THREE.Box3().setFromBufferAttribute(position);
    const center = bounds.getCenter(new THREE.Vector3());
    const topTolerance = (bounds.max.y - bounds.min.y) * 0.001;
    const topPoints = new Map();
    for (let vertex = 0; vertex < position.count; vertex++) {
        if (bounds.max.y - position.getY(vertex) > topTolerance) continue;
        const x = position.getX(vertex);
        const z = position.getZ(vertex);
        topPoints.set(`${x.toFixed(6)}|${z.toFixed(6)}`, { x, z });
    }

    const stations = [...topPoints.values()].sort((first, second) =>
        Math.atan2(first.z - center.z, first.x - center.x) -
        Math.atan2(second.z - center.z, second.x - center.x)
    );
    if (stations.length < 4) return null;

    const incoming = new THREE.Vector2();
    const outgoing = new THREE.Vector2();
    for (const [index, station] of stations.entries()) {
        const previous = stations[(index + stations.length - 1) % stations.length];
        const next = stations[(index + 1) % stations.length];
        incoming.set(station.x - previous.x, station.z - previous.z).normalize();
        outgoing.set(next.x - station.x, next.z - station.z).normalize();
        station.tangent = incoming.clone().add(outgoing).normalize();
    }

    const stationByVertex = new Uint32Array(position.count);
    for (let vertex = 0; vertex < position.count; vertex++) {
        const x = position.getX(vertex);
        const z = position.getZ(vertex);
        let closest = Infinity;
        for (const [index, station] of stations.entries()) {
            const distance = (x - station.x) ** 2 + (z - station.z) ** 2;
            if (distance < closest) {
                closest = distance;
                stationByVertex[vertex] = index;
            }
        }
    }
    return {
        geometry,
        stations,
        stationByVertex,
        originalPosition: position.clone(),
        originalNormal: geometry.getAttribute('normal')?.clone()
    };
}

export function updatePipingDimensions(pipingData, scaleX, scaleZ) {
    for (const { geometry, stations, stationByVertex, originalPosition, originalNormal } of pipingData) {
        const position = geometry.getAttribute('position');
        const normal = geometry.getAttribute('normal');
        const transformedTangent = new THREE.Vector2();
        const frames = stations.map(({ x, z, tangent }) => {
            transformedTangent.set(tangent.x * scaleX, tangent.y * scaleZ).normalize();
            return {
                x: x * scaleX,
                z: z * scaleZ,
                cosine: tangent.dot(transformedTangent),
                sine: tangent.cross(transformedTangent)
            };
        });

        for (let vertex = 0; vertex < position.count; vertex++) {
            const stationIndex = stationByVertex[vertex];
            const station = stations[stationIndex];
            const frame = frames[stationIndex];
            const offsetX = originalPosition.getX(vertex) - station.x;
            const offsetZ = originalPosition.getZ(vertex) - station.z;
            position.setXYZ(vertex,
                frame.x + offsetX * frame.cosine - offsetZ * frame.sine,
                originalPosition.getY(vertex),
                frame.z + offsetX * frame.sine + offsetZ * frame.cosine);
            if (normal && originalNormal) {
                const normalX = originalNormal.getX(vertex);
                const normalZ = originalNormal.getZ(vertex);
                normal.setXYZ(vertex,
                    normalX * frame.cosine - normalZ * frame.sine,
                    originalNormal.getY(vertex),
                    normalX * frame.sine + normalZ * frame.cosine);
            }
        }
        position.needsUpdate = true;
        if (normal) normal.needsUpdate = true;
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
    }
}

export function applyFabricProjection(shader, fabricTilesPerMeter, fabricWorldToLocal) {
    shader.uniforms.fabricTilesPerMeter = fabricTilesPerMeter;
    shader.uniforms.fabricWorldToLocal = fabricWorldToLocal;
    shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>
            uniform mat4 fabricWorldToLocal;
            varying vec3 vFabricPosition;
            varying vec3 vFabricNormal;`)
        .replace('#include <project_vertex>', `#include <project_vertex>
            vFabricPosition = (fabricWorldToLocal * modelMatrix * vec4(transformed, 1.0)).xyz;
            vFabricNormal = (fabricWorldToLocal * vec4(inverseTransformDirection(transformedNormal, viewMatrix), 0.0)).xyz;`);

    shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
            uniform float fabricTilesPerMeter;
            uniform mat4 fabricWorldToLocal;
            varying vec3 vFabricPosition;
            varying vec3 vFabricNormal;

            const float diagonalScale = 0.70710678;

            vec4 sampleFabric(sampler2D tex, vec3 point, vec4 sides, float top) {
                vec2 forward = vec2((point.x + point.z) * diagonalScale, point.y);
                vec2 backward = vec2((point.x - point.z) * diagonalScale, point.y);
                return texture2D(tex, point.zy) * sides.x
                     + texture2D(tex, point.xy) * sides.y
                     + texture2D(tex, forward) * sides.z
                     + texture2D(tex, backward) * sides.w
                     + texture2D(tex, point.xz) * top;
            }

            vec2 fabricNormalDetail(sampler2D tex, vec2 uv) {
                vec3 sampleNormal = texture2D(tex, uv).xyz * 2.0 - 1.0;
                return sampleNormal.xy / max(sampleNormal.z, 0.35);
            }`)
        .replace('#include <map_fragment>', `
            vec3 fabricPoint = vFabricPosition * fabricTilesPerMeter;
            vec3 fabricNormal = normalize(vFabricNormal);
            vec3 fabricWeights = pow(abs(fabricNormal), vec3(6.0));
            fabricWeights /= dot(fabricWeights, vec3(1.0));
            vec2 sideNormal = fabricNormal.xz / max(length(fabricNormal.xz), 0.0001);
            vec4 sideWeights = pow(abs(vec4(sideNormal,
                (sideNormal.x - sideNormal.y) * diagonalScale,
                (sideNormal.x + sideNormal.y) * diagonalScale)), vec4(20.0));
            sideWeights *= (fabricWeights.x + fabricWeights.z) / max(dot(sideWeights, vec4(1.0)), 0.0001);
            #ifdef USE_MAP
                diffuseColor *= sampleFabric(map, fabricPoint, sideWeights, fabricWeights.y);
            #endif
        `)
        .replace('#include <roughnessmap_fragment>', `
            float roughnessFactor = roughness;
            #ifdef USE_ROUGHNESSMAP
                roughnessFactor *= sampleFabric(roughnessMap, fabricPoint, sideWeights, fabricWeights.y).g;
            #endif
        `)
        .replace('#include <normal_fragment_maps>', `
            #ifdef USE_NORMALMAP_TANGENTSPACE
                vec2 detailX = fabricNormalDetail(normalMap, fabricPoint.zy) * normalScale;
                vec2 detailY = fabricNormalDetail(normalMap, fabricPoint.xz) * normalScale;
                vec2 detailZ = fabricNormalDetail(normalMap, fabricPoint.xy) * normalScale;
                vec2 detailForward = fabricNormalDetail(normalMap,
                    vec2((fabricPoint.x + fabricPoint.z) * diagonalScale, fabricPoint.y)) * normalScale;
                vec2 detailBackward = fabricNormalDetail(normalMap,
                    vec2((fabricPoint.x - fabricPoint.z) * diagonalScale, fabricPoint.y)) * normalScale;
                vec3 detail = vec3(0.0, detailX.y, detailX.x) * sideWeights.x
                            + vec3(detailY.x, 0.0, detailY.y) * fabricWeights.y
                            + vec3(detailZ.x, detailZ.y, 0.0) * sideWeights.y
                            + vec3(detailForward.x * diagonalScale, detailForward.y, detailForward.x * diagonalScale) * sideWeights.z
                            + vec3(detailBackward.x * diagonalScale, detailBackward.y, -detailBackward.x * diagonalScale) * sideWeights.w;
                detail -= fabricNormal * dot(detail, fabricNormal);
                vec3 worldDetail = (vec4(detail, 0.0) * fabricWorldToLocal).xyz;
                normal = normalize(normal + mat3(viewMatrix) * worldDetail);
            #endif
        `);
}
